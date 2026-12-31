# Proposal: ship position map, next steps

Date: 2026-12-31. Status: step 1 built (sailing range rings), the rest is a proposal.

Source: Peter Biesenbach's feedback (WhatsApp) on the ship position page added to the report PDFs on 2026-12-28 (`src/lib/mapPage.ts`).

## What Peter asked for

1. Show the course: where the ship has been for the last 6 hours and where it will head for the next 6 hours or so.
2. Perhaps link an interactive map as a supplement, if this is too difficult for a static picture.
3. Add hospitals in the vicinity and evacuation distances.

All three are doable. The course fits on the static map, so it does not depend on the interactive map.

## Built: sailing range rings

Adrian chose rings over an arrow: they show which ports the ship can reach and by when, need nothing new from the crew, and still hold if the ship diverts.

- The map around the ship has rings for 6, 12 and 24 hours at the cruise speed in the officer's profile. The world map has none: they are too small to read there.
- A "Sailing range" line lists the distances for 6, 12, 24 and 48 hours and the speed used.
- No cruise speed (also partner keys and the free version): no rings, the page is as before.
- The rings are straight-line distances. They ignore land, so in the North Sea example part of the Baltic is inside the 24 h ring. The footer says so. Real sea routes would be a bigger job.
- The nearest port can be an offshore oil terminal (Agbami, off Nigeria), which is no help to a sick person. To discuss together with the hospitals.

## 1. Course, next 6 hours (not built)

- Already available: position, destination, and the ship's cruise speed (`cruise_speed_knots` in the user profile, used for ETA).
- Simple version: a dashed arrow towards the destination, with a mark at 6 hours. At 12 knots that is 72 nm.
- Problem: a straight line to the destination can cross land.
- Better version: two optional report fields, **Course** and **Speed**, read off the bridge instruments. The arrow then shows the real heading, labelled "estimated from course and speed".
- If they are empty: use destination and cruise speed, and leave the arrow out if the line crosses land.

## 2. Course, last 6 hours (harder)

We only know the position at the time of the report.

| Option | Verdict |
|---|---|
| Optional "Position 6 hours ago" field, copied from the ship's log | Simple and reliable. Preferred |
| Phone or tablet records GPS in the background | Battery use, permissions, and Marina is usually opened only when someone is sick |
| Buy AIS ship-tracking data | Automatic, but costs money, needs satellite coverage far offshore, and tells a third party which ship we are asking about |

## 3. Hospitals and evacuation distances (useful, the data is the hard part)

- Calculating distances is easy. A hospital list that is correct worldwide is not. OpenStreetMap is a possible source, but its details on emergency departments and helipads are patchy.
- Start with the North Sea and Baltic, with a list checked by Peter: the 3 nearest hospitals, with distance in nm and direction.
- Facts only: "Hospital X, 96 nm". No "recommended hospital", no "within helicopter range". Such advice could affect the class I documentation-only position.
- Run even the factual version past Sven before building it.

## 4. Interactive map (later, as a supplement)

- A link or QR code on the map page opens a page on marinahealth.eu where the doctor can zoom and switch hospitals on and off.
- Host the map ourselves. The current map deliberately sends no position to a map service; a Google Maps link would break that.
- The link carries only coordinates, no patient or ship name.
- The PDF must still work without it, since the doctor may read it on paper.

## Order

1. Done: sailing range rings from the cruise speed (API only)
2. Course and Speed fields (API, website, iOS, Android)
3. "Position 6 hours ago" field (API, website, iOS, Android)
4. Hospitals, North Sea and Baltic first
5. Interactive map

## Open points

- [ ] Peter: can he help check a hospital list for the North Sea and Baltic?
- [ ] Sven: is a factual list of nearby hospitals with distances fine for class I?
- [ ] Peter: are the rings enough, or does he still need the course? Does the Baltic example bother him?
