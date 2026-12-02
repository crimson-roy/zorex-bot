# Z_Cut project persistence

## Storage model

- The browser keeps local recovery copies in IndexedDB, with a localStorage fallback.
- Signed-in Ari users can sync project JSON and media-reference metadata to their Zorex account through `/api/workspace/zcut-projects`.
- Cloud sync never uploads source video, audio, or image bytes.
- A `.zcut` file is a portable JSON project. The normal export contains project structure and media references only. The optional **Export with media** action embeds source files in the package (250 MB client-side cap).
- On another device, opening a project shows its media references. Use **Relink media** to select the original files. Exact filename matches are linked automatically; when only one item is missing, the selected file can be linked to it even if renamed.

## API

All routes are same-origin and scoped to the authenticated Ari account.

- `GET /api/workspace/zcut-projects` — list project summaries.
- `PUT /api/workspace/zcut-projects` — create or replace one project. Requires the Ari CSRF header.
- `GET /api/workspace/zcut-projects/:id` — fetch one project.
- `DELETE /api/workspace/zcut-projects/:id` — delete one project. Requires the Ari CSRF header.

The server stores project metadata under the configured Ari data directory in `zcutProjects/`, using a SHA-256 account filename and restrictive file permissions. Current limits are 50 projects per account, 2 MiB per project and 8 MiB per account.

## Recovery and navigation

- Meaningful edits schedule an autosave after a short debounce; a 60-second interval is a backup.
- Local recovery remains available when the account is signed out or the network is unavailable.
- The Projects panel lists local recovery copies and cloud projects.
- Returning to Ari prompts when edits are still pending.
- Timeline zoom has buttons, Ctrl/Command + wheel, and two-finger pinch zoom. The Fit button frames the current composition duration.

## Browser file access

The project save action requests a destination through `showSaveFilePicker` when the browser supports it. Otherwise it falls back to a standard download. Import and media relinking use explicit browser file pickers; the editor does not receive silent, unrestricted filesystem access.

## Projects home

- Opening Z_Cut shows the projects home when the device (or the signed-in account) has saved projects: a grid of cards with a thumbnail, last-edited time, length and layer count, plus **New project** and **Open a .zcut file**. The **Projects** button opens the same screen.
- A card warns when some of its footage is not kept in the app and will need relinking.
- Each card has a delete button. Deleting removes the local copy and the cloud copy; footage files on the device are not touched.
- **Share** hands the `.zcut` file to the system share sheet when the browser allows sharing that file type, otherwise it saves the file.

## Footage kept in the app

- Imported footage is copied into the browser's IndexedDB (`zcut-media-v1`), keyed by media id, so a project reopens with its footage after a reload, on phones as well as desktop.
- A file is skipped when the browser reports too little free storage. The home screen shows the space used and has **Stop keeping footage** and **Clear kept footage**.
- Copies that no saved project uses are removed when a project is deleted.
- Kept footage never leaves the device. Cloud sync is unchanged: project data and media references only.

## Missing footage

- A layer whose footage is missing draws a white card with a large **Z**, at the size the original footage had, so layout and animation stay visible. The card is drawn at run time; nothing is downloaded or embedded.
- Missing files are listed under **Missing footage** in the Project panel. Tapping one opens the file picker and links the chosen file to that item, even if it was renamed.

## AI Link commands

- `saveProject { name? }`, `listProjects`, `openProject { id | name }`, `newProject { name? }`.

## Aspect ratio and canvas size

- The monitor's aspect menu offers 9:16, 16:9, 1:1, 4:5, 3:4, 4:3, 2:3 and 21:9, plus **Custom size…**, which opens Composition settings with width × height boxes (16 to 7680 pixels). A custom size shows in the menu as its exact pixels.
- The projects home has an **Aspect ratio** section: pick a shape or type a size for new projects, or apply it to the open project. The choice is remembered on the device (`zcut-new-size`).

## Moving layers

- Timeline, touch: hold a clip, then drag, to move the layer in time and up or down. Holding and letting go without moving still multi-selects.
- Layer panel: drag a row up or down to restack (mouse: drag; touch: hold, then drag).

## Preview audio

- Preview sound plays through one scheduled Web Audio mix (the same placement the export uses) instead of one media element per layer, so layers stay in sync with each other and the picture. The picture follows the audio clock, and the output delay reported by the device is compensated.
- The mix is re-planned after a seek, a loop, or an edit during playback.
- Layers with time remap or freeze, and files over 30 minutes or 300 MB, keep playing through their media element.
- As in the export, a speed change also changes pitch.
