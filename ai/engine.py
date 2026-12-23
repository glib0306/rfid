"""SmartCampus RFID local AI engine (SRS 5.5, 11).

The Node server owns the database. It sends data to this script as JSON on stdin and
reads JSON from stdout, so the engine needs no database driver and never touches
student records: it only sees counts per gate per 15 minutes.

    python engine.py train      < {"rows": [...], "algorithm": "auto", ...}
    python engine.py predict    < {"artifactPath": "...", "rows": [...], "date": "YYYY-MM-DD"}
    python engine.py anomalies  < {"rows": [...], "days": 7}
    python engine.py info

Uses scikit-learn when installed (Random Forest, Gradient Boosting, Linear Regression,
Isolation Forest). Without it, falls back to plain-Python linear regression and a robust
z-score detector, so the service still runs on a bare Python 3.7+.
"""
import json
import math
import os
import pickle
import sys
from collections import defaultdict
from datetime import date, datetime, timedelta

try:
    import numpy as np
    from sklearn.ensemble import GradientBoostingRegressor, IsolationForest, RandomForestRegressor
    from sklearn.linear_model import LinearRegression
    HAVE_SKLEARN = True
except Exception:  # pragma: no cover - depends on the machine
    HAVE_SKLEARN = False

SLOT_FIRST = 6 * 4   # 06:00
SLOT_LAST = 18 * 4   # 18:00 (exclusive)
FEATURES = ["weekday", "slot", "slot_sq", "lag_week", "avg_same_weekday", "avg_slot_all", "is_peak_morning", "is_peak_afternoon"]


# ---------------------------------------------------------------- data preparation

def parse_ts(s):
    return datetime.strptime(s[:16], "%Y-%m-%d %H:%M")


def to_series(rows):
    """rows: [{"ts": "YYYY-MM-DD HH:MM", "value": n}] -> ({(date, slot): value}, sorted dates)."""
    series = defaultdict(float)
    days = set()
    for r in rows:
        t = parse_ts(r["ts"])
        slot = t.hour * 4 + t.minute // 15
        series[(t.date(), slot)] += float(r["value"])
        days.add(t.date())
    return series, sorted(days)


def features_for(series, days_set, d, slot):
    wd = d.weekday()
    lag = series.get((d - timedelta(days=7), slot), 0.0) if (d - timedelta(days=7)) in days_set else None
    same = [series.get((d - timedelta(days=7 * k), slot), 0.0) for k in range(1, 5) if (d - timedelta(days=7 * k)) in days_set]
    allslot = [series.get((p, slot), 0.0) for p in days_set if d - timedelta(days=28) <= p < d]
    avg_same = sum(same) / len(same) if same else (sum(allslot) / len(allslot) if allslot else 0.0)
    return [
        float(wd), float(slot), float(slot * slot) / 100.0,
        float(lag if lag is not None else avg_same), float(avg_same),
        float(sum(allslot) / len(allslot)) if allslot else 0.0,
        1.0 if 28 <= slot < 36 else 0.0,   # 07:00-09:00
        1.0 if 58 <= slot < 66 else 0.0,   # 14:30-16:30
    ]


def build_dataset(series, days):
    days_set = sorted(days)
    X, y, keys = [], [], []
    for d in days_set:
        history = [p for p in days_set if p < d]
        if len([p for p in history if p.weekday() == d.weekday()]) < 1:
            continue  # need at least one earlier same weekday
        hs = set(history)
        for slot in range(SLOT_FIRST, SLOT_LAST):
            X.append(features_for(series, _SortedSet(history, hs), d, slot))
            y.append(series.get((d, slot), 0.0))
            keys.append((d, slot))
    return X, y, keys


class _SortedSet(list):
    """List of dates that also answers `in` in O(1)."""

    def __init__(self, items, as_set):
        super().__init__(items)
        self._s = as_set

    def __contains__(self, item):
        return item in self._s


# ---------------------------------------------------------------- models

def mae(a, b):
    return sum(abs(x - y) for x, y in zip(a, b)) / max(1, len(a))


def rmse(a, b):
    return math.sqrt(sum((x - y) ** 2 for x, y in zip(a, b)) / max(1, len(a)))


def solve_linear(X, y, ridge=1e-3):
    """Plain-Python least squares with a small ridge term (fallback when no scikit-learn)."""
    n = len(X[0]) + 1
    A = [[0.0] * n for _ in range(n)]
    b = [0.0] * n
    for row, target in zip(X, y):
        v = [1.0] + row
        for i in range(n):
            b[i] += v[i] * target
            for j in range(n):
                A[i][j] += v[i] * v[j]
    for i in range(1, n):
        A[i][i] += ridge
    # Gaussian elimination with partial pivoting.
    for col in range(n):
        piv = max(range(col, n), key=lambda r: abs(A[r][col]))
        A[col], A[piv] = A[piv], A[col]
        b[col], b[piv] = b[piv], b[col]
        if abs(A[col][col]) < 1e-12:
            continue
        for r in range(col + 1, n):
            f = A[r][col] / A[col][col]
            for c in range(col, n):
                A[r][c] -= f * A[col][c]
            b[r] -= f * b[col]
    w = [0.0] * n
    for i in reversed(range(n)):
        s = b[i] - sum(A[i][j] * w[j] for j in range(i + 1, n))
        w[i] = s / A[i][i] if abs(A[i][i]) > 1e-12 else 0.0
    return w


class PyLinear:
    def fit(self, X, y):
        self.w = solve_linear(X, y)
        return self

    def predict(self, X):
        return [max(0.0, self.w[0] + sum(a * b for a, b in zip(self.w[1:], row))) for row in X]


class MovingAverage:
    """Baseline: mean of the same weekday and slot in recent weeks (feature index 4)."""

    def fit(self, X, y):
        return self

    def predict(self, X):
        return [row[4] for row in X]


def make_model(name):
    if name == "moving_average":
        return MovingAverage()
    if not HAVE_SKLEARN:
        return PyLinear()
    if name == "random_forest":
        return RandomForestRegressor(n_estimators=150, min_samples_leaf=3, random_state=7, n_jobs=1)
    if name == "gradient_boosting":
        return GradientBoostingRegressor(n_estimators=250, max_depth=3, learning_rate=0.05, random_state=7)
    return LinearRegression()


def predict(model, X):
    if HAVE_SKLEARN and not isinstance(model, (PyLinear, MovingAverage)):
        return [max(0.0, float(v)) for v in model.predict(np.array(X))]
    return model.predict(X)


def fit(model, X, y):
    if HAVE_SKLEARN and not isinstance(model, (PyLinear, MovingAverage)):
        return model.fit(np.array(X), np.array(y))
    return model.fit(X, y)


# ---------------------------------------------------------------- commands

def cmd_train(p):
    series, days = to_series(p["rows"])
    holdout_days = int(p.get("holdoutDays", 5))
    if len(days) < holdout_days + 3:
        raise ValueError("Not enough history: need at least %d days with traffic, have %d" % (holdout_days + 3, len(days)))
    X, y, keys = build_dataset(series, days)
    cut = days[-holdout_days]
    train_idx = [i for i, k in enumerate(keys) if k[0] < cut]
    test_idx = [i for i, k in enumerate(keys) if k[0] >= cut]
    Xtr, ytr = [X[i] for i in train_idx], [y[i] for i in train_idx]
    Xte, yte = [X[i] for i in test_idx], [y[i] for i in test_idx]

    candidates = [p.get("algorithm", "auto")]
    if candidates[0] == "auto":
        candidates = ["linear_regression", "random_forest", "gradient_boosting"] if HAVE_SKLEARN else ["linear_regression"]
    baseline = MovingAverage()
    base_pred = baseline.predict(Xte)
    results = []
    for name in candidates:
        m = fit(make_model(name), Xtr, ytr)
        pr = predict(m, Xte)
        results.append({"algorithm": name, "mae": round(mae(pr, yte), 3), "rmse": round(rmse(pr, yte), 3)})
    best = min(results, key=lambda r: r["mae"])

    final = fit(make_model(best["algorithm"]), X, y)  # refit on all data
    residual_sd = best["rmse"]
    os.makedirs(p["artifactDir"], exist_ok=True)
    path = os.path.join(p["artifactDir"], "%s-%s.pkl" % (p["modelCode"], p["version"]))
    with open(path, "wb") as f:
        pickle.dump({"model": final, "algorithm": best["algorithm"], "residual_sd": residual_sd, "features": FEATURES,
                     "engine": "scikit-learn" if HAVE_SKLEARN else "python"}, f)
    return {
        "algorithm": best["algorithm"],
        "engine": "scikit-learn" if HAVE_SKLEARN else "python-fallback",
        "artifactPath": path,
        "evaluation": {
            "holdout_days": holdout_days, "train_rows": len(Xtr), "test_rows": len(Xte),
            "mae": best["mae"], "rmse": best["rmse"],
            "baseline_mae": round(mae(base_pred, yte), 3), "baseline_rmse": round(rmse(base_pred, yte), 3),
            "candidates": results, "features": FEATURES,
            "first_day": str(days[0]), "last_day": str(days[-1]),
        },
    }


def cmd_predict(p):
    with open(p["artifactPath"], "rb") as f:
        art = pickle.load(f)
    series, days = to_series(p["rows"])
    target = datetime.strptime(p["date"], "%Y-%m-%d").date()
    history = [d for d in days if d < target]
    hs = _SortedSet(history, set(history))
    X = [features_for(series, hs, target, slot) for slot in range(SLOT_FIRST, SLOT_LAST)]
    preds = predict(art["model"], X)
    sd = float(art.get("residual_sd", 0.0))
    out = []
    for slot, v in zip(range(SLOT_FIRST, SLOT_LAST), preds):
        out.append({"slot": "%02d:%02d" % (slot // 4, (slot % 4) * 15), "value": round(v, 2),
                    "low": round(max(0.0, v - 1.28 * sd), 2), "high": round(v + 1.28 * sd, 2)})
    return {"date": p["date"], "algorithm": art["algorithm"], "points": out}


def cmd_anomalies(p):
    """rows: [{"gate_id": 1, "ts": "...", "value": n}]. Flags unusual 15-minute counts in the last `days` days."""
    by_gate = defaultdict(list)
    for r in p["rows"]:
        by_gate[r["gate_id"]].append(r)
    since = (datetime.now() - timedelta(days=int(p.get("days", 7)))).date()
    flagged = []
    for gate_id, rows in by_gate.items():
        series, days = to_series(rows)
        cells = []  # (date, slot, value, expected)
        for d in days:
            for slot in range(SLOT_FIRST, SLOT_LAST):
                hist = [series.get((x, slot), 0.0) for x in days if x < d and x.weekday() == d.weekday()][-4:]
                if len(hist) < 2:
                    continue
                cells.append((d, slot, series.get((d, slot), 0.0), sorted(hist)[len(hist) // 2], hist))
        if not cells:
            continue
        if HAVE_SKLEARN and len(cells) >= 50:
            feats = np.array([[c[0].weekday(), c[1], c[2], c[2] - c[3]] for c in cells])
            iso = IsolationForest(n_estimators=200, contamination=float(p.get("contamination", 0.01)), random_state=7).fit(feats)
            scores = -iso.score_samples(feats)
            labels = iso.predict(feats)
            for c, s, lab in zip(cells, scores, labels):
                if lab == -1 and c[0] >= since and abs(c[2] - c[3]) >= 5:
                    flagged.append({"gate_id": gate_id, "ts": "%s %02d:%02d" % (c[0], c[1] // 4, (c[1] % 4) * 15),
                                    "observed": c[2], "expected": c[3], "score": round(float(s), 4), "method": "isolation_forest"})
        else:
            for c in cells:
                if c[0] < since:
                    continue
                med = c[3]
                mad = sorted(abs(h - med) for h in c[4])[len(c[4]) // 2] or 1.0
                z = 0.6745 * (c[2] - med) / mad
                if abs(z) > 4 and abs(c[2] - med) >= 5:
                    flagged.append({"gate_id": gate_id, "ts": "%s %02d:%02d" % (c[0], c[1] // 4, (c[1] % 4) * 15),
                                    "observed": c[2], "expected": med, "score": round(abs(z), 3), "method": "robust_z"})
    return {"engine": "scikit-learn" if HAVE_SKLEARN else "python-fallback", "anomalies": flagged}


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "info"
    try:
        if cmd == "info":
            out = {"engine": "scikit-learn" if HAVE_SKLEARN else "python-fallback", "python": sys.version.split()[0]}
        else:
            payload = json.load(sys.stdin)
            out = {"train": cmd_train, "predict": cmd_predict, "anomalies": cmd_anomalies}[cmd](payload)
        json.dump({"ok": True, "result": out}, sys.stdout)
    except Exception as e:  # report errors as JSON so the server can show them
        json.dump({"ok": False, "error": "%s: %s" % (type(e).__name__, e)}, sys.stdout)
        sys.exit(1)


if __name__ == "__main__":
    main()
