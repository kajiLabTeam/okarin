-- psql -v organization_id=<existing local organization UUID>
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO buildings (organization_id, name)
VALUES (:'organization_id'::uuid, 'Local Dev Building')
RETURNING id AS building_id \gset

SELECT gen_random_uuid() AS floor_id \gset
INSERT INTO floors (id, organization_id, building_id, level, name, image_object_path,
                    scale, map_width_px, map_height_px)
VALUES (:'floor_id', :'organization_id', :'building_id', 1, '1F',
        'organizations/' || :'organization_id'::uuid || '/floors/' || :'floor_id' || '/map.svg',
        0.05, 4000, 4000)
RETURNING image_object_path \gset

INSERT INTO pedestrians (organization_id, display_name, height)
VALUES (:'organization_id', 'Local Dev Pedestrian', 1.70)
RETURNING id AS pedestrian_id \gset

COMMIT;
SELECT :'building_id' AS building_id, :'floor_id' AS floor_id,
       :'pedestrian_id' AS pedestrian_id, :'image_object_path' AS image_object_path;
