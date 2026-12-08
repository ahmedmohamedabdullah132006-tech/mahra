// Duas under every photo — short gentle supplications for Mahra: her
// protection, happiness, peace of mind, and blessings, fitting the calm
// Mø7rtÿ theme. Shared by the visitor app (main.js) and the admin
// page (admin.js).
// When a photo is added, one is picked automatically and stored in the
// photo doc's `caption` field — the uploader types nothing. Photos added
// before captions existed have no stored caption, so the gallery falls
// back to a deterministic pick by position (index % list length), which
// means EVERY photo always shows a dua under it.

export const DUA_CAPTIONS = [
  'اللهم احفظها بعينك التي لا تنام',
  'اللهم أسعد قلبها وبارك في أيامها',
  'اللهم ارزقها راحة البال وطمأنينة القلب',
  'اللهم احفظها من كل سوء وشر',
  'اللهم اجعل أيامها كلها فرح وسرور',
  'اللهم نوّر دربها ويسّر أمرها',
  'اللهم ارزقها سعادة لا تنتهي',
  'اللهم احفظ قلبها من كل هم وحزن',
  'اللهم اجعلها في حفظك ورعايتك دائمًا',
  'اللهم بارك في عمرها وصحتها',
  'اللهم املأ قلبها سكينة ورضا',
  'اللهم حقق لها كل ما تتمنى',
  'اللهم اجعل الخير في طريقها أينما ذهبت',
  'اللهم احفظها لأهلها وبارك فيها',
  'اللهم ارزقها طمأنينة تملأ روحها',
  'اللهم اجعل ابتسامتها لا تفارق وجهها',
  'اللهم احفظها من عين الحاسدين',
  'اللهم اكتب لها التوفيق في كل خطوة',
  'اللهم ارزقها قلبًا مطمئنًا ونفسًا راضية',
  'اللهم اجعل حياتها مليئة بالبركة والنور',
  'اللهم احفظها وارعها برحمتك',
  'اللهم اجعل لها في كل يوم فرحة جديدة',
  'اللهم ارزقها من حيث لا تحتسب',
  'اللهم اجعلها قرة عين لمن يحبها',
];

// Random pick for a newly added photo.
export function randomCaption() {
  return DUA_CAPTIONS[Math.floor(Math.random() * DUA_CAPTIONS.length)];
}

// Deterministic fallback for photos without a stored caption — same
// position in the (newest-first) gallery always shows the same dua.
export function captionForIndex(i) {
  return DUA_CAPTIONS[((i % DUA_CAPTIONS.length) + DUA_CAPTIONS.length) % DUA_CAPTIONS.length];
}
