-- Indexes found missing during load testing of reports (cards report scanned all access events).
ALTER TABLE access_events ADD KEY ix_access_card (card_id, occurred_at);
ALTER TABLE passage_events ADD KEY ix_passage_dir_time (direction, occurred_at);
