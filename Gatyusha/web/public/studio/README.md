# Research studio assets

Approved VB ink-cat researcher: charcoal cat, amber eyes, ivory researcher jacket with VB icon and a small cloud between the ears.

Generated for this feature with imagegen, 2026-11-23, from the approved character/room references and the repository's actual icon. Fixed-view raster assets, not a rigged 3D model.

- room-v1.png: empty 12-computer room; actors are separate dynamic overlays.
- cat-atlas-v2.png: 4 columns × 2 rows, transparent background; four walk poses, then four seated work poses.
- cat-utility-v1.png: 4 columns × 2 rows, transparent background; folder, offer, receive, raised paw, mug, reading, stretch, board pointer.

Do not resample atlases or change grid dimensions without updating the renderer. Preserve transparent backgrounds. Character identity and visual style should remain consistent across variants.

## Room v2

- room-v2.png: same fixed camera and 12 computers, rug moved under table pedestal, clear board area. Foreground monitor regions are reused as depth masks.
- cat-work-rest-v2.png: 4 columns × 2 rows, transparent; rear typing cycle on top, rear seated/standing and front drinking/holding on the bottom.
- Desk anchors, aisles, sofa seats and performance positions live in studio-motion.ts. The same asset coordinates are used for all room views.

## Low table and exchange poses

- room-low-table-v3.png: localized low round table in the existing room camera. The client blends only the central area to keep desks and their masks registered.
- cat-handoff-v1.png: 2 × 2 transparent atlas. Top row faces right (giver offers, then empty hands). Bottom row faces left (receiver reaches, then holds the folder). The presentation changes both frames together.
- At desks, the seated body uses the neutral rear pose; only the independently placed paw pair animates.

## Floor layout v4

- room-floor-v4.png: six physically separate two-seat benches with twelve floor-standing chairs. The low handoff table and rug are centered between the desks. Geometry is calibrated in studio-motion.ts; chair masks reuse the room art.
