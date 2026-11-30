-- migrate:up
ALTER TABLE recordings
  ADD COLUMN pedestrian_height_meters double precision,
  ADD COLUMN pedestrian_height_source text,
  ADD CONSTRAINT recordings_pedestrian_height_snapshot_check CHECK (
    (pedestrian_height_meters IS NULL AND pedestrian_height_source IS NULL)
    OR (
      pedestrian_height_meters IS NOT NULL
      AND pedestrian_height_meters > 0
      AND pedestrian_height_meters <= 3
      AND pedestrian_height_source IS NOT NULL
      AND pedestrian_height_source IN ('member_profile', 'pedestrian')
    )
  );

-- migrate:down
ALTER TABLE recordings
  DROP CONSTRAINT recordings_pedestrian_height_snapshot_check,
  DROP COLUMN pedestrian_height_source,
  DROP COLUMN pedestrian_height_meters;
