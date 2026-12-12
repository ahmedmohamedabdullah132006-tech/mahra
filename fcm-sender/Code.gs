/**
 * Mø7rtÿ — FCM push sender (Google Apps Script).
 *
 * Sends real push notifications to the Mø7rtÿ Android app (v2.0+)
 * via Firebase Cloud Messaging HTTP v1. The app itself is a WebView
 * wrapper; only the native v2.0 APK can receive these.
 *
 * Firebase project: mahra-10957 (ONLY this project — Cinderella's
 * project is separate and is NOT touched by this script).
 *
 * ============ SETUP (needs Ahmed, one time) ============
 * NO service account, NO key file: the script uses its OWN OAuth
 * token (ScriptApp.getOAuthToken()). The manifest (appsscript.json)
 * declares the only two scopes the script needs — Firebase Messaging
 * (to send via FCM HTTP v1) and Datastore (to read Firestore via
 * REST) — so this token is valid for both APIs.
 * 1) Apps Script project:
 *    - Go to https://script.google.com > New project, paste this whole
 *      file as Code.gs AND the appsscript.json content as the project
 *      manifest (the appsscript.json file in the editor).
 *    - Time zone is Africa/Cairo (set in the manifest; also check
 *      Project Settings) — the midnight trigger must fire at 00:00
 *      Cairo time.
 *    - No script properties are needed for auth. Optional:
 *        notify_visits = "off" to stop "Mahra opened the app"
 *      notifications (they fire once per app open and can be frequent).
 * 2) Triggers + authorization: in the Apps Script editor, run
 *    setupTriggers() ONCE. Google will ask Ahmed to approve the
 *    script's access — approve the two scopes (Firebase Messaging
 *    + Datastore). It creates: (a) dailyMessageJob every day at
 *    00:00 (Cairo), (b) pollJob every 1 minute. Re-run it after
 *    any edit.
 * 3) Firestore rule for push_tokens — publish this in the Firebase
 *    console (Firestore > Rules) for project mahra-10957:
 *        match /push_tokens/{token} {
 *          allow read: if request.auth != null
 *            && request.auth.token.email == 'ahmedmohamedabdullah132006@gmail.com';
 *          allow create, update: if true;
 *          allow delete: if false;
 *        }
 *    (Public create/update: the app writes its token from the WebView
 *    with no login. Tokens are never publicly readable — only the admin.)
 * 4) On the phones: install Mø7rtÿ v2.0 APK and ALLOW notifications
 *    when asked (Android 13+). Both phones register their tokens in
 *    Firestore collection push_tokens with a `who` field ('ahmed' /
 *    'mahra') — the sender notifies ONLY the other person.
 * 5) Test: run testSend('mahra') and testSend('ahmed') from the editor;
 *    each phone should get one test notification.
 *
 * ============ HOW IT WORKS ============
 * - dailyMessageJob (00:00 Cairo): computes today's message exactly like
 *   the app (Day 1 = 2026-12-08, 100 messages, wrapping). A Firestore
 *   daily_messages/day-N override (written from the admin page) takes
 *   precedence. Sent ONLY to Mahra's tokens (the daily message is hers).
 * - pollJob (every 1 min): watches Firestore via REST and notifies the
 *   OTHER person:
 *     meta/updates   -> new/edited writing (poem), new photo, today's
 *                       message edited. Routing: poem/message are always
 *                       Ahmed's (admin-only) -> Mahra. Photo: the newest
 *                       photo doc's `by` field decides the direction.
 *     message_reads  -> a read recorded (who 'ahmed' -> Mahra, 'mahra' ->
 *                       Ahmed). Includes the day number.
 *     theme/current  -> theme changed (updatedBy 'ahmed'/'mahra') ->
 *                       the other person, with the theme's Arabic name.
 *     visits         -> Mahra opened the app (who 'mahra') -> Ahmed.
 *                       One notification per app open — can be switched
 *                       off with script property notify_visits = "off".
 * - Dedup: the last processed timestamp/id per source is kept in Script
 *   Properties (last_meta_ms, last_read_ms/id, last_theme_ms,
 *   last_visit_ms/id, last_daily_day), so no event ever notifies twice.
 * - Messages are DATA-only: {title, body, view, kind}. The app shows
 *   the system notification itself and opens the right tab on tap.
 * - Dead tokens (FCM says UNREGISTERED) are deleted from push_tokens.
 */

var PROJECT_ID = 'mahra-10957';
var FIRESTORE_BASE = 'https://firestore.googleapis.com/v1/projects/'
    + PROJECT_ID + '/databases/(default)/documents';
var FCM_SEND_URL = 'https://fcm.googleapis.com/v1/projects/'
    + PROJECT_ID + '/messages:send';
var START_DATE_ISO = '2026-12-08'; // Day 1, same as the app

// The 100 bundled daily messages, copied verbatim from the app's
// src/messages.js (re-run the generator to refresh after an edit).
var DAILY_MESSAGES = [
  "ربنا يوفقك النهاردة، ويفتح لك أبواب الخير من حيث لا تحتسبين. أنتِ قدها، وكل تعبك مش هيضيع.",
  "صباح الخير يا مهرة. ربنا يكتب لك يوم هادي وجميل، ويرزقك راحة بال وطمأنينة من أول اليوم لآخره.",
  "ربنا يديكِ النجاح في كل خطوة. كمّلي، حتى الخطوات الصغيرة بتقرّبك من حلمك.",
  "اللهم اجعل يومك سهلًا وميسّرًا، وبارك لك في وقتك وجهدك. تعبك النهاردة هو نجاح بكرة.",
  "أنتِ أقوى مما تتخيلي. كل يوم صعب بيعدّي بيعلّمك حاجة، وبيخلّيكِ أقرب للي نفسك فيه.",
  "ربنا يرزقك فرحة من غير ما تتوقعيها. خلي قلبك مطمّن، ربنا شايف تعبك ومش ناسيه.",
  "اليوم يوم جديد وفرصة جديدة. ابدئي بهدوء، وخديها خطوة خطوة، وربنا معاكِ.",
  "اللهم ارزق مهرة سكينة في قلبها، ونور في طريقها، وتوفيق في كل حاجة بتعملها.",
  "متستعجليش النتيجة، المهم إنك ماشية في الطريق الصح. ربنا يبارك في سعيك ويكملك على خير.",
  "ربنا يسهّل عليكِ كل صعب، ويقرّب لك كل بعيد، ويجعل تعبك كله بفايدة.",
  "كل يوم بتتعبّي فيه هو يوم بيبني فيكِ حاجة حلوة. استمري، أنتِ على الطريق الصح.",
  "اللهم اجعل هذا اليوم خيرًا لها، واكتب لها فيه التوفيق والرضا وراحة البال.",
  "فكّري في كل حاجة حلوة حصلت لك، وقدّ إيه أنتِ قوية. ربنا معاكِ في اللي جاي كمان.",
  "ربنا يديكِ صحة وعافية، ويبعد عنك التعب والهم، ويملأ يومك بركة وسكينة.",
  "لو اليوم بدأ صعب، متخافيش. ربنا بيفتح بعد الضيق فرج، وبعد التعب راحة.",
  "أنتِ تستاهلي كل خير. ربنا يرزقك على قد تعبك ونيّتك الحلوة.",
  "اللهم وفّق مهرة في شغلها ودراستها وحياتها، واجعل كل خطوة ليها خير وبركة.",
  "كل صباح هو بداية جديدة من ربنا. خدي نفس عميق، وابدئي يومك بابتسامة وهدوء.",
  "ربنا يرزقك ناس طيبة حواليكِ، وكلام حلو يطبطب على قلبك في وقت التعب.",
  "متحمّليش نفسك فوق طاقتها. اعملي اللي تقدري عليه، وسيبي الباقي على ربنا.",
  "اللهم اجعل لمهرة من كل هم فرجًا، ومن كل ضيق مخرجًا، ومن كل حلم حقيقة.",
  "نجاحك مش محتاج تكوني مثالية، محتاج بس تكمّلي. وأنتِ بتكمّلي كل يوم، برافو عليكِ.",
  "ربنا يبارك فيكِ وفي أهلك وفي كل اللي بتحبيهم، ويحفظكم من كل شر.",
  "لو الدنيا ضغطت عليكِ النهاردة، افتكري إن الضغط ده مؤقت، وقوتك دايمة.",
  "اللهم ارزقها رزقًا واسعًا حلالًا طيبًا، وبارك لها فيه وفي وقتها.",
  "كل تعب بتتعبيه النهاردة ربنا هيعوّضك عنه أضعاف. اصبري وكمّلي.",
  "أنتِ مش لوحدك. ربنا معاكِ، وكل اللي بيحبوكِ معاكِ، ولو بالدعاء.",
  "ربنا يكتب لكِ يوم مليان حاجات حلوة صغيرة: كلمة طيبة، خبر حلو، لحظة هدوء.",
  "اللهم اجعل قلب مهرة مطمئنًا بذكرك، وراضيًا بقضائك، وشاكرًا لنعمك.",
  "الطريق الطويل بيبدأ بخطوة. خطوتك النهاردة مهمة، فخديها بثقة.",
  "ربنا يوفقك في اللي بتذاكريه أو بتشتغلي عليه، ويجعل تعبك في ميزان حسناتك.",
  "متقارنيش نفسك بحد. كل واحد ليه طريقه ووقته. طريقك حلو، ووقتك جاي.",
  "اللهم احفظ مهرة بحفظك، واكلأها برعايتك، وابعد عنها كل سوء.",
  "لو حسّيتي بالتعب، ارتاحي شوية. الراحة مش كسل، الراحة جزء من الطريق.",
  "ربنا يرزقك فرحة تنسيكِ كل التعب، وضحكة من القلب في وقت ما تتوقعيهاش.",
  "أنتِ عملتِ حاجات كتير حلوة قبل كده، وهتعملي أكتر. صدّقي في نفسك.",
  "اللهم اجعل يوم مهرة مليئًا بالبركة، ويسّر لها أمورها كلها.",
  "كل يوم جديد ربنا بيبعت لك فرصة جديدة. دوري عليها، هتلاقيها في التفاصيل الصغيرة.",
  "ربنا يقوّيكِ على كل حاجة صعبة، ويجعل الصعب سهل عليكِ.",
  "متخليش يوم وحش يخلّيكِ تنسي إن في أيام حلوة كتير جاية. ربنا كبير.",
  "اللهم ارزق مهرة علمًا نافعًا، وعملًا صالحًا، وقلبًا مطمئنًا.",
  "كل خطوة بتاخديها لقدّام، حتى لو بطيئة، فهي تقدّم. كمّلي ومتوقفيش.",
  "ربنا يديكِ من الخير أكتر مما تتمني، ويحقق لك اللي في بالك.",
  "لو الدنيا بايظة معاكِ النهاردة، افتكري إن بكرة يوم جديد، وربنا بيبدّل الحال.",
  "اللهم اجعل لمهرة نورًا في قلبها، ونورًا في دربها، ونورًا في وجهها.",
  "تعبك مش ضعف، تعبك دليل إنك بتحاولي. والمحاولة نفسها نجاح.",
  "ربنا يبارك في صحتك وعمرك، ويديكِ طاقة تكمّلي يومك بهدوء.",
  "كل حاجة بتحصل ليها حكمة. ربنا شايف الصورة كاملة، فاطمّني.",
  "اللهم وفّق مهرة لما تحب وترضى، واصرف عنها كل ما يؤذيها.",
  "أنتِ جميلة بأخلاقك ونيّتك وطيبة قلبك. ربنا يحفظك ويبارك فيكِ.",
  "لو محتاجة كلمة حلوة النهاردة، فهي دي: أنتِ قدها، وربنا معاكِ، وهتعدّي.",
  "ربنا يرزقك السكينة وسط الزحمة، والهدوء وسط الدوشة، والراحة بعد التعب.",
  "كل يوم بتصحّي فيه بصحة وعافية فهو نعمة كبيرة. الحمد لله على يوم جديد.",
  "اللهم اجعل مهرة من الصابرين الشاكرين، واكتب لها أجر الصابرين.",
  "مش لازم تخلّصي كل حاجة النهاردة. خلّصي اللي تقدري عليه، والباقي بكرة.",
  "ربنا يفتح لك أبواب رزق وخير وفرح، ويبعد عنك كل هم وحزن.",
  "أنتِ أقوى من كل اللي عدّى عليكِ، وهتكوني أقوى من اللي جاي. ثقي في نفسك.",
  "ربنا يحفظ أهلك ويبارك فيهم، ويجعلهم سند ليكِ في كل وقت.",
  "لو حسيتي إنك تايهة، ارجعي لربنا بالدعاء. الدعاء بيهدّي القلب وينوّر الطريق.",
  "اللهم اجعل هذا اليوم بداية خير لمهرة، ونهاية لكل هم.",
  "كل حلم بدأ بفكرة صغيرة. فكرتك وحلمك يستاهلوا إنك تكمّلي عشانهم.",
  "ربنا يديكِ على قد نيتك الطيبة، ونيّتك الطيبة تستاهل كل خير.",
  "متخافيش من بكرة. بكرة في إيد ربنا، وربنا رحيم وكريم.",
  "اللهم ارزق مهرة راحة بال لا تنتهي، وفرحة لا تنقطع، وخير لا يُعد.",
  "أنتِ تستاهلي يوم حلو. ربنا يجعل يومك حلو من أوله لآخره.",
  "لو التعب زاد عليكِ، افتكري إن ربنا لا يكلّف نفسًا إلا وسعها. أنتِ قدّها.",
  "ربنا يوفقك في امتحاناتك وشغلك، ويجعل تعب السهر كله بفايدة.",
  "كل مرة بتقعي فيها وبتقومي، بتقومي أقوى. القومة نفسها بطولة.",
  "اللهم اجعل مهرة قرة عين لأهلها، واجعل أهلها قرة عين لها.",
  "خدي يومك بهدوء: شوية شغل، شوية راحة، شوية دعاء. التوازن سر الراحة.",
  "ربنا يرزقك من حيث لا تحتسبين، ويجعل لكِ في كل خطوة توفيقًا.",
  "أنتِ مش محتاجة تكوني كاملة، أنتِ محتاجة بس تكوني أنتِ. وده كفاية.",
  "اللهم اجعل لمهرة في كل يوم فرحة جديدة، وفي كل خطوة بركة جديدة.",
  "لو الناس ضغطت عليكِ، افتكري إن رأي ربنا فيكِ أهم من رأي الناس كلها.",
  "ربنا يبارك في وقتك، ويجعل يومك منتجًا وهاديًا في نفس الوقت.",
  "كل صعوبة بتعدّي عليها بتسيب فيكِ قوة جديدة. أنتِ بتكبري كل يوم.",
  "اللهم احفظ مهرة من كل عين وحسد وشر، وبارك لها في حياتها.",
  "ابدئي يومك بدعاء: يا رب وفّقني ويسّر لي أمري. وباقي اليوم على ربنا.",
  "ربنا يرزقك صحبة طيبة تفرّح قلبك، وتشجّعك في وقت التعب.",
  "أنتِ عملتِ مجهود كبير، حتى لو محدش شايفه. ربنا شايفه، وهيكافئك عليه.",
  "اللهم اجعل مهرة من أهل الخير والبركة، واكتب لها التوفيق في كل طريق تسلكه.",
  "لو اليوم كان تقيل، نامي وارتاحي. بكرة يوم جديد ونفس جديد من ربنا.",
  "ربنا يديكِ حكمة في قراراتك، وصبر في انتظارك، ورضا في قلبك.",
  "كل تفصيلة حلوة في يومك هي رسالة من ربنا إنك محبوبة ومحفوظة.",
  "اللهم ارزق مهرة سعادة الدنيا والآخرة، واجعل قلبها عامرًا بالإيمان.",
  "متستسلميش في نص الطريق. اللي وصل للنص يقدر يكمّل للآخر.",
  "ربنا يوفقك ويعينك على كل مسؤولياتك، ويخفّف عنك الحمل.",
  "أنتِ قدوة للي حواليكِ بأخلاقك واجتهادك. كمّلي، أنتِ ماشية صح.",
  "اللهم اجعل يوم مهرة أجمل مما تتوقع، وأسعد مما تتمنى.",
  "لو حسيتي بالوحدة، افتكري إن ربنا أقرب إليكِ من أي حد، وبيسمع دعاكِ.",
  "ربنا يرزقك النجاح اللي يفرّح قلبك وقلب أهلك، ويكون بداية خير أكبر.",
  "كل يوم جديد هو صفحة جديدة من ربنا. اكتبي فيها حاجة حلوة تفرّحك.",
  "اللهم اجعل مهرة ممن تحبهم وترضى عنهم، وبارك لها في عمرها وعملها.",
  "تعب النهاردة هيبقى ذكرى حلوة بكرة، لما تشوفي نتيجة تعبك قدامك.",
  "ربنا يقوّي قلبك، ويثبّت خطواتك، ويجعل لكِ من كل طريق خيرًا.",
  "لو الدنيا ضيّقت عليكِ، افتكري إن فرج ربنا قريب، وإن بعد العسر يسرًا.",
  "اللهم ارزقها طمأنينة القلب، وراحة النفس، وسلامة الصدر.",
  "أنتِ تستاهلي إنك تفرحي بنفسك وبإنجازاتك، حتى الصغيرة منها.",
  "كل دعوة بتدعيها ربنا سامعها. كمّلي دعاء، فالدعاء بيغيّر القدر.",
  "اللهم اجعل لمهرة يومًا مليئًا بالأمل، وقلبًا مليئًا بالرضا، وطريقًا مليئًا بالنور.",
];

// Theme ids -> Arabic names (same as the app's src/themes.js).
var THEME_NAMES = {
  'mahra': 'مهرة الوردي', 'night-blue': 'ليلة هادية',
  'royal-gold': 'ذهبي ملكي', 'sky': 'سماء صافية',
  'violet': 'بنفسجي حالم', 'mint': 'نعناعي هادي',
  'peach': 'خوخي دافي', 'crimson': 'وردة حمرا',
  'silver': 'فضي أنيق', 'mocha': 'موكا'
};

/* ---------------- auth (the script's own OAuth token) ---------------- */

// No service account, no key file: the script authenticates with its
// OWN OAuth token (ScriptApp.getOAuthToken()). The manifest
// (appsscript.json) declares the only two scopes the script needs —
// Firebase Messaging (FCM HTTP v1) and Datastore (Firestore REST) —
// so this token is valid for both APIs. Google asks Ahmed to approve
// those scopes once when setupTriggers() is first run; the triggers
// then run with the same authorization. A fresh token is fetched per
// call (the Apps Script runtime caches it internally).
function getAccessToken_() {
  return ScriptApp.getOAuthToken();
}

/* ---------------- Firestore REST helpers ---------------- */

function fsFetch_(url, method, payload) {
  var opts = {
    method: method || 'get',
    headers: { Authorization: 'Bearer ' + getAccessToken_() },
    muteHttpExceptions: true
  };
  if (payload) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(payload);
  }
  var res = UrlFetchApp.fetch(url, opts);
  var code = res.getResponseCode();
  var text = res.getContentText();
  if (code >= 200 && code < 300) return text ? JSON.parse(text) : null;
  if (code === 404) return null;
  throw new Error('Firestore ' + method + ' ' + url + ' -> ' + code + ': ' + text);
}

function fsGetDoc_(path) {
  return fsFetch_(FIRESTORE_BASE + '/' + path, 'get');
}

function fsDeleteDoc_(path) {
  try { fsFetch_(FIRESTORE_BASE + '/' + path, 'delete'); } catch (e) { /* ignore */ }
}

/** Newest docs of a collection, ordered by `at` descending. */
function fsNewest_(collectionId, limit) {
  var res = fsFetch_(FIRESTORE_BASE + ':runQuery', 'post', {
    structuredQuery: {
      from: [{ collectionId: collectionId }],
      orderBy: [{ field: { fieldPath: 'at' }, direction: 'DESCENDING' }],
      limit: limit || 5
    }
  });
  var out = [];
  (res || []).forEach(function (row) {
    if (row.document) out.push(row.document);
  });
  return out;
}

function fStr_(fields, name) {
  return fields && fields[name] && fields[name].stringValue
    ? fields[name].stringValue : '';
}
function fInt_(fields, name) {
  return fields && fields[name] && fields[name].integerValue
    ? parseInt(fields[name].integerValue, 10) : 0;
}
function fTsMs_(fields, name) {
  if (!fields || !fields[name] || !fields[name].timestampValue) return 0;
  var ms = new Date(fields[name].timestampValue).getTime();
  return isNaN(ms) ? 0 : ms;
}
function docId_(doc) {
  var parts = (doc.name || '').split('/');
  return parts[parts.length - 1];
}

/* ---------------- tokens + FCM send ---------------- */

/** All tokens whose `who` matches (doc id IS the token). */
function tokensFor_(who) {
  var res = fsFetch_(FIRESTORE_BASE + '/push_tokens?pageSize=100', 'get');
  var out = [];
  (res && res.documents || []).forEach(function (d) {
    var f = d.fields || {};
    if (fStr_(f, 'who') === who) {
      var t = fStr_(f, 'token') || docId_(d);
      if (t) out.push(t);
    }
  });
  return out;
}

function sendFcm_(token, data) {
  var res = UrlFetchApp.fetch(FCM_SEND_URL, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + getAccessToken_() },
    payload: JSON.stringify({ message: { token: token, data: data } }),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code >= 200 && code < 300) return true;
  var text = res.getContentText();
  Logger.log('FCM send failed for token ' + token.slice(0, 12) + '…: ' + code + ' ' + text);
  if (text.indexOf('UNREGISTERED') !== -1 || text.indexOf('NOT_FOUND') !== -1) {
    fsDeleteDoc_('push_tokens/' + encodeURIComponent(token)); // dead token
  }
  return false;
}

/** Notify every token of `who` ('ahmed' or 'mahra'). */
function notify_(who, data) {
  var tokens = tokensFor_(who);
  if (!tokens.length) {
    Logger.log('notify ' + who + ': no tokens registered');
    return 0;
  }
  var sent = 0;
  tokens.forEach(function (t) { if (sendFcm_(t, data)) sent++; });
  Logger.log('notify ' + who + ' [' + data.kind + ']: ' + sent + '/' + tokens.length + ' sent');
  return sent;
}

/* ---------------- daily message (00:00 Cairo) ---------------- */

/** Today's date in Cairo + day number, exactly like the app. */
function todayInfo_() {
  var cairo = Utilities.formatDate(new Date(), 'Africa/Cairo', 'yyyy-MM-dd');
  var parts = cairo.split('-');
  var todayMs = Date.UTC(+parts[0], +parts[1] - 1, +parts[2]);
  var startMs = Date.UTC(2026, 11, 8); // 2026-12-08
  var diff = Math.floor((todayMs - startMs) / 86400000);
  var idx = ((diff % DAILY_MESSAGES.length) + DAILY_MESSAGES.length) % DAILY_MESSAGES.length;
  return { dateStr: cairo, dayNumber: idx + 1, text: DAILY_MESSAGES[idx] };
}

function dailyMessageJob() {
  var info = todayInfo_();
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('last_daily_day') === info.dateStr) {
    Logger.log('daily: already sent for ' + info.dateStr);
    return;
  }
  // A Firestore override for today (written from the admin page) wins.
  var text = info.text;
  try {
    var over = fsGetDoc_('daily_messages/day-' + info.dayNumber);
    if (over && over.fields && fStr_(over.fields, 'text')) {
      text = fStr_(over.fields, 'text');
    }
  } catch (e) { Logger.log('daily override read failed: ' + e); }
  notify_('mahra', {
    title: 'رسالة اليوم 💌',
    body: text,
    view: 'messages',
    kind: 'daily'
  });
  props.setProperty('last_daily_day', info.dateStr);
  Logger.log('daily: sent day ' + info.dayNumber + ' (' + info.dateStr + ')');
}


/** Fajr dua — a new dawn dua for Mahra every morning (~05:10 Cairo). */
var FAJR_DUAS = [
  'اللهم في هذا الفجر ارزق مهرة راحة بال لا تنقطع، وفرحة تليق بقلبها.',
  'يا رب مع نور الفجر نور قلب مهرة وطريقها، واكتب لها الخير حيث كان.',
  'اللهم اجعل صباح مهرة بداية كل جميل، واصرف عنها كل هم وحزن.',
  'ربنا يفتح لك أبواب الرزق والستر يا مهرة، ويحفظك من كل شر.',
  'اللهم ارزق مهرة سكينة في قلبها وقوة في بدنها ونورًا في وجهها.',
  'يا رب اجعل يوم مهرة سهلًا ميسرًا، وبارك لها في وقتها وعملها.',
  'اللهم احفظ مهرة بعينك التي لا تنام، واجعلها دائمًا في أمانك.',
  'ربنا يكتب لك يا مهرة في هذا اليوم فرحة من حيث لا تحتسبين.',
  'اللهم اجعل لمهرة من كل هم فرجًا ومن كل ضيق مخرجًا.',
  'يا رب ارزق مهرة الصحة والعافية، واشرح صدرها ويسر أمرها.',
  'اللهم اجعل صباحها صباح خير وبركة، ومساءها مساء رضا وطمأنينة.',
  'ربنا يبارك فيك يا مهرة وفي أهلك، ويجمعكم دائمًا على الخير.',
  'اللهم ارزق مهرة قلبًا مطمئنًا وروحًا هادئة ونفسًا راضية.',
  'يا رب حقق لمهرة ما تتمنى، واجعل القادم أجمل مما مضى.',
  'اللهم اصرف عن مهرة كل سوء، وقرب منها كل خير.',
  'ربنا يجعل يومك يا مهرة مليئًا بالضحك والرضا وراحة القلب.',
  'اللهم ارزق مهرة توفيقًا في كل خطوة، ونجاحًا يفرح قلبها.',
  'يا رب اجعل لمهرة نصيبًا من كل خير تقسمه في هذا اليوم.',
  'اللهم احفظ ضحكة مهرة، ولا ترها في نفسها ولا في من تحب مكروهًا.',
  'ربنا ينور دربك يا مهرة ويكتب لك السعادة في الدنيا والآخرة.',
  'اللهم اجعل هذا الفجر بداية فرج قريب لمهرة ولكل من تحب.',
  'يا رب ارزق مهرة رزقًا واسعًا حلالًا طيبًا وبارك لها فيه.',
  'اللهم اجعل مهرة من أسعد خلقك اليوم وكل يوم.',
  'ربنا يطبطب على قلبك يا مهرة ويجبر خاطرك جبرًا يليق بكرمه.',
  'اللهم ارزق مهرة حبًا صادقًا وقلبًا لا يحزن أبدًا.',
  'يا رب اجعل صباح مهرة صباح انتصار على كل تعب وهم.',
  'اللهم اكتب لمهرة في هذا اليوم قبولًا في الأرض والسماء.',
  'ربنا يحقق لك يا مهرة أمنية طال انتظارها، ويفرح قلبك بها.',
  'اللهم اجعل مهرة في حفظك ورعايتك في كل لحظة من يومها.',
  'يا رب اختم يوم مهرة بفرحة، وابدأ غدها ببشرى خير.',
];
function fajrDuaJob() {
  var info = todayInfo_();
  var dua = FAJR_DUAS[(info.dayNumber - 1) % FAJR_DUAS.length];
  notify_('mahra', {
    title: 'دعاء الفجر 🌅',
    body: dua,
    view: 'messages', kind: 'fajr'
  });
  Logger.log('fajr: sent day ' + info.dayNumber);
}

/* ---------------- polling (every 1 minute) ---------------- */

function pollJob() {
  pollMeta_();
  pollReads_();
  pollTheme_();
  pollVisits_();
  pollMoods_();
}

/** meta/updates — new/edited writing, new photo, today's message edited. */
function pollMeta_() {
  var props = PropertiesService.getScriptProperties();
  var lastMs = parseInt(props.getProperty('last_meta_ms') || '0', 10) || 0;
  var doc;
  try { doc = fsGetDoc_('meta/updates'); } catch (e) { Logger.log('meta read failed: ' + e); return; }
  if (!doc || !doc.fields) return;
  var ms = fTsMs_(doc.fields, 'updatedAt');
  if (!ms || ms <= lastMs) return;
  var kind = fStr_(doc.fields, 'kind') || 'message';
  var label = fStr_(doc.fields, 'label') || 'فيه حاجة جديدة';
  var view = kind === 'poem' ? 'poems' : kind === 'photo' ? 'photos' : kind === 'bouquet' ? 'garden' : 'messages';
  if (kind === 'poem' || kind === 'message') {
    // Writings and message edits are admin-only: always Ahmed -> Mahra.
    notify_('mahra', {
      title: kind === 'poem' ? 'كتابة جديدة من أحمد 🪶' : 'رسالة اليوم اتحدثت 💌',
      body: label, view: view, kind: 'content'
    });
  } else if (kind === 'photo') {
    // Photos can be added by either side: the newest photo's `by`
    // decides the direction.
    var by = 'ahmed';
    try {
      var photos = fsNewest_('photos', 1);
      if (photos.length) by = fStr_(photos[0].fields, 'by') || 'ahmed';
    } catch (e) { Logger.log('photo direction read failed: ' + e); }
    notify_(by === 'mahra' ? 'ahmed' : 'mahra', {
      title: 'صورة جديدة 🖼️', body: label, view: 'photos', kind: 'content'
    });
  } else if (kind === 'bouquet') {
    // Bouquets are admin-only: always Ahmed -> Mahra.
    notify_('mahra', {
      title: 'أحمد بعتلك بوكيه ورد 💐', body: 'افتحي التطبيق وشوفيه ♡',
      view: 'garden', kind: 'content'
    });
  } else {
    notify_('mahra', { title: 'تحديث جديد ✨', body: label, view: view, kind: 'content' });
  }
  props.setProperty('last_meta_ms', String(ms));
}

/** message_reads — a read recorded by one side notifies the other. */
function pollReads_() {
  var props = PropertiesService.getScriptProperties();
  var lastMs = parseInt(props.getProperty('last_read_ms') || '0', 10) || 0;
  var docs;
  try { docs = fsNewest_('message_reads', 5); } catch (e) { Logger.log('reads read failed: ' + e); return; }
  var newestMs = lastMs;
  docs.slice().reverse().forEach(function (d) { // oldest first
    var ms = fTsMs_(d.fields, 'at');
    if (!ms || ms <= lastMs) return;
    var who = fStr_(d.fields, 'who');
    var day = fInt_(d.fields, 'day');
    if (who === 'mahra') {
      notify_('ahmed', {
        title: 'مهرة قرأت رسالة اليوم ✓',
        body: day ? 'اليوم ' + day : 'رسالة اليوم',
        view: 'messages', kind: 'read'
      });
    } else if (who === 'ahmed') {
      notify_('mahra', {
        title: 'أحمد سجّل قراءته ✓',
        body: day ? 'اليوم ' + day : 'رسالة اليوم',
        view: 'messages', kind: 'read'
      });
    }
    if (ms > newestMs) newestMs = ms;
  });
  if (newestMs > lastMs) props.setProperty('last_read_ms', String(newestMs));
}

/** theme/current — a theme change notifies the other side. */
function pollTheme_() {
  var props = PropertiesService.getScriptProperties();
  var lastMs = parseInt(props.getProperty('last_theme_ms') || '0', 10) || 0;
  var doc;
  try { doc = fsGetDoc_('theme/current'); } catch (e) { Logger.log('theme read failed: ' + e); return; }
  if (!doc || !doc.fields) return;
  var ms = fTsMs_(doc.fields, 'updatedAt');
  if (!ms || ms <= lastMs) return;
  var by = fStr_(doc.fields, 'updatedBy');
  var themeId = fStr_(doc.fields, 'themeId');
  if (by === 'ahmed' || by === 'mahra') {
    var name = THEME_NAMES[themeId] || 'ثيم جديد';
    notify_(by === 'ahmed' ? 'mahra' : 'ahmed', {
      title: 'الثيم اتغيّر 🎨',
      body: (by === 'ahmed' ? 'أحمد غيّر الثيم — «' : 'مهرة غيّرت الثيم — «') + name + '»',
      view: 'themes', kind: 'theme'
    });
  }
  props.setProperty('last_theme_ms', String(ms));
}

/** visits — Mahra opening the app notifies Ahmed (once per open). */
function pollVisits_() {
  var props = PropertiesService.getScriptProperties();
  if ((props.getProperty('notify_visits') || 'on') === 'off') return;
  var lastMs = parseInt(props.getProperty('last_visit_ms') || '0', 10) || 0;
  var docs;
  try { docs = fsNewest_('visits', 5); } catch (e) { Logger.log('visits read failed: ' + e); return; }
  var newestMs = lastMs;
  docs.slice().reverse().forEach(function (d) { // oldest first
    var ms = fTsMs_(d.fields, 'at');
    if (!ms || ms <= lastMs) return;
    if (fStr_(d.fields, 'who') === 'mahra') {
      notify_('ahmed', {
        title: 'مهرة فتحت التطبيق ♡',
        body: 'دخلت التطبيق دلوقتي',
        view: 'messages', kind: 'visit'
      });
    }
    if (ms > newestMs) newestMs = ms;
  });
  if (newestMs > lastMs) props.setProperty('last_visit_ms', String(newestMs));
}


/** moods — a sad/tired mood from Mahra notifies Ahmed to check on her. */
function pollMoods_() {
  var props = PropertiesService.getScriptProperties();
  var lastMs = parseInt(props.getProperty('last_mood_ms') || '0', 10) || 0;
  var docs;
  try { docs = fsNewest_('moods', 1); } catch (e) { Logger.log('moods read failed: ' + e); return; }
  if (!docs.length) return;
  var ms = fTsMs_(docs[0].fields, 'at');
  if (!ms || ms <= lastMs) return;
  var mood = fStr_(docs[0].fields, 'mood') || '';
  if (mood === 'sad' || mood === 'tired') {
    notify_('ahmed', {
      title: mood === 'sad' ? 'مهرة زعلانة 😔' : 'مهرة تعبانة 😢',
      body: 'طمن عليها يا أحمد ♡',
      view: 'garden', kind: 'mood'
    });
  }
  props.setProperty('last_mood_ms', String(ms));
}

/* ---------------- triggers + test ---------------- */

/** Run once from the editor to (re)create both triggers. */
function setupTriggers() {
  var triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function (t) {
    var fn = t.getHandlerFunction();
    if (fn === 'dailyMessageJob' || fn === 'pollJob' || fn === 'fajrDuaJob') ScriptApp.deleteTrigger(t);
  });
  // Script timezone is Africa/Cairo (set in appsscript.json; also
  // check Project Settings) so 00:00 means midnight in Cairo.
  ScriptApp.newTrigger('dailyMessageJob').timeBased().everyDays(1).atHour(0).create();
  ScriptApp.newTrigger('pollJob').timeBased().everyMinutes(1).create();
  ScriptApp.newTrigger('fajrDuaJob').timeBased().everyDays(1).atHour(5).nearMinute(10).create();
  Logger.log('Triggers created: dailyMessageJob at 00:00, fajrDuaJob ~05:10, pollJob every 10 min');
}

/** Manual test: run testSend('mahra') or testSend('ahmed') from the editor. */
function testSend(who) {
  notify_(who === 'ahmed' ? 'ahmed' : 'mahra', {
    title: 'Mø7rtÿ — اختبار الإشعارات 🔔',
    body: 'لو وصلتك دي، الإشعارات شغالة ♡',
    view: 'messages', kind: 'content'
  });
}
