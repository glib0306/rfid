import React from 'react';
import { CssBaseline, ThemeProvider, createTheme, CircularProgress, Box, Alert, Button } from '@mui/material';
import { AuthProvider, useAuth } from './lib/auth';
import { LiveProvider } from './lib/live';
import { useRoute } from './lib/hooks';
import { NotifyProvider } from './components/common';
import { Layout, NAV } from './components/Layout';
import { LoginPage } from './pages/Login';

// Each page is its own file, downloaded the first time it is opened, so signing in does not wait
// for every page (and the chart library) to load.
function lazyPage<K extends string>(load: () => Promise<Record<K, React.ComponentType>>, name: K) {
  return React.lazy(() => load().then((m) => ({ default: m[name] })));
}
const PAGES: Record<string, React.ComponentType> = {
  dashboard: lazyPage(() => import('./pages/Dashboard'), 'DashboardPage'),
  crowd: lazyPage(() => import('./pages/Crowd'), 'CrowdPage'),
  students: lazyPage(() => import('./pages/Students'), 'StudentsPage'),
  cards: lazyPage(() => import('./pages/Cards'), 'CardsPage'),
  attendance: lazyPage(() => import('./pages/Attendance'), 'AttendancePage'),
  security: lazyPage(() => import('./pages/Security'), 'SecurityPage'),
  devices: lazyPage(() => import('./pages/Devices'), 'DevicesPage'),
  emergency: lazyPage(() => import('./pages/Emergency'), 'EmergencyPage'),
  audit: lazyPage(() => import('./pages/Audit'), 'AuditPage'),
  settings: lazyPage(() => import('./pages/Settings'), 'SettingsPage'),
  classroom: lazyPage(() => import('./pages/Classroom'), 'ClassroomPage'),
  academic: lazyPage(() => import('./pages/Academic'), 'AcademicPage'),
  facilities: lazyPage(() => import('./pages/Facilities'), 'FacilitiesPage'),
  transport: lazyPage(() => import('./pages/Transport'), 'TransportPage'),
  reports: lazyPage(() => import('./pages/Reports'), 'ReportsPage'),
  ai: lazyPage(() => import('./pages/Ai'), 'AiPage'),
  system: lazyPage(() => import('./pages/System'), 'SystemPage'),
  portal: lazyPage(() => import('./pages/Parent'), 'ParentPage'),
  announcements: lazyPage(() => import('./pages/Announcements'), 'AnnouncementsPage'),
};

/**
 * If a page file cannot be loaded (most often because the server was updated while this tab was
 * open, so the old file names are gone), offer a reload instead of leaving a blank screen.
 */
class PageErrorBoundary extends React.Component<{ route: string; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(prev: { route: string }) { if (prev.route !== this.props.route && this.state.failed) this.setState({ failed: false }); }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Alert severity="error" action={<Button color="inherit" size="small" onClick={() => window.location.reload()}>Reload</Button>}>
        This page could not be loaded. The system may have been updated, or the connection dropped. Reload to try again.
      </Alert>
    );
  }
}

const theme = createTheme({
  palette: { primary: { main: '#1f5fbf' }, secondary: { main: '#00897b' }, background: { default: '#f6f8fb' } },
  shape: { borderRadius: 10 },
  typography: { fontFamily: '"Inter", "Segoe UI", Roboto, Arial, sans-serif' },
  components: {
    MuiTableCell: { styleOverrides: { head: { fontWeight: 600, whiteSpace: 'nowrap' } } },
    MuiButton: { defaultProps: { disableElevation: true }, styleOverrides: { root: { textTransform: 'none' } } },
  },
});

function Shell() {
  const { user, ready, can } = useAuth();
  const [route, go] = useRoute();
  if (!ready) return <Box sx={{ display: 'grid', placeItems: 'center', height: '100vh' }}><CircularProgress /></Box>;
  if (!user) return <LoginPage />;
  const allowed = NAV.filter((n) => !n.perm || can(n.perm));
  const item = NAV.find((n) => n.route === route);
  // The default route is the dashboard; roles without it (parents) land on their first page instead.
  const target = item && (!item.perm || can(item.perm)) ? route : route === 'dashboard' && allowed.length ? allowed[0].route : null;
  const Page = target ? PAGES[target] : null;
  return (
    <LiveProvider>
      <Layout route={target || route} go={go}>
        {Page ? (
          <PageErrorBoundary route={target!}>
            <React.Suspense fallback={<Box sx={{ display: 'grid', placeItems: 'center', py: 8 }}><CircularProgress /></Box>}>
              <Page />
            </React.Suspense>
          </PageErrorBoundary>
        ) : allowed.length
          ? <Alert severity="info">That page isn't available to your role. <a href={`#/${allowed[0].route}`}>Go to {allowed[0].label}</a>.</Alert>
          : <Alert severity="warning">Your account has no dashboard permissions. Ask an administrator to assign a role.</Alert>}
      </Layout>
    </LiveProvider>
  );
}

export function App() {
  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <NotifyProvider>
        <AuthProvider><Shell /></AuthProvider>
      </NotifyProvider>
    </ThemeProvider>
  );
}
