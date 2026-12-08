// Videos are BUNDLED files inside the app — NOT links and NOT Firestore.
// Ahmed rejected video links entirely (no YouTube, no links).
//
// How to add a video (when Ahmed sends one in chat):
//   1. Put the mp4 file in public/videos/ (e.g. public/videos/video1.mp4).
//   2. Add one line to VIDEOS below: { file: 'videos/video1.mp4', title: 'عنوان الفيديو' }
//   3. Rebuild and push — the gallery picks it up automatically.
//
// The list starts EMPTY because Ahmed hasn't sent any video yet. The
// gallery handles an empty list gracefully (shows "لسه مفيش فيديوهات هنا").
export const VIDEOS = [];
