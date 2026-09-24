const UA = 'Mozilla/5.0 (Linux; Android 12; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

function ok(platform, data) { return { code: 200, msg: '解析成功', platform, data }; }
function fail(msg, code = 500) { return { code, msg }; }

function detectPlatform(url) {
  if (/kuaishou\.com|gifshow\.com|kwai/.test(url)) return 'kuaishou';
  if (/xiaohongshu\.com|xhslink\.com|xhslink\.cn|xhs\.cn/.test(url)) return 'xiaohongshu';
  return 'unknown';
}

async function resolveRedirect(url) {
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'follow', headers: { 'User-Agent': UA } });
    return res.url || url;
  } catch (e) { return url; }
}

async function fetchHtml(url, extraHeaders = {}) {
  const res1 = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9', ...extraHeaders },
    redirect: 'manual',
  });
  var cookies = '';
  const setCookie = res1.headers.get('set-cookie');
  if (setCookie) cookies = setCookie.split(';')[0];
  var text = await res1.text();
  if (text.indexOf('_$jsvmprt') >= 0 && cookies) {
    const res2 = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9', 'Cookie': cookies, ...extraHeaders },
      redirect: 'follow',
    });
    if (res2.ok) text = await res2.text();
  }
  return text;
}

function cleanUrl(u) {
  if (!u) return '';
  u = String(u).replace(/\\u002F/g, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&');
  if (u.indexOf('http://') === 0) u = 'https://' + u.substring(7);
  return u;
}

// ========== 小红书解析 ==========

async function parseXiaohongshu(originalUrl) {
  var realUrl = await resolveRedirect(originalUrl);
  var html = await fetchHtml(realUrl, { Referer: 'https://www.xiaohongshu.com/' });

  var title = '', cover = '', videoUrl = '', authorName = '', authorId = '', authorAvatar = '', images = [], livePhotos = [];
  var noteIsVideo = false;

  var stateStart = html.indexOf('__INITIAL_STATE__=');
  if (stateStart >= 0) {
    stateStart += '__INITIAL_STATE__='.length;
    while (stateStart < html.length && (html[stateStart] === ' ' || html[stateStart] === '"')) stateStart++;
    if (html[stateStart] === '{') {
      var depth = 1, inStr = false, escape = false, endIdx = stateStart + 1;
      for (; endIdx < html.length && depth > 0; endIdx++) {
        var ch = html[endIdx];
        if (escape) { escape = false; continue; }
        if (ch === '\\' && inStr) { escape = true; continue; }
        if (ch === '"' && !escape) { inStr = !inStr; continue; }
        if (inStr) continue;
        if (ch === '{') depth++;
        if (ch === '}') depth--;
      }
      if (depth === 0) {
        try {
          var state = JSON.parse(html.substring(stateStart, endIdx).replace(/undefined/g, 'null'));
          var noteData = null;
          if (state.noteData && state.noteData.data && state.noteData.data.noteData) {
            noteData = state.noteData.data.noteData;
          } else if (state.note && state.note.noteDetailMap) {
            var map = state.note.noteDetailMap;
            var keys = Object.keys(map);
            if (keys.length > 0) noteData = map[keys[0]] && map[keys[0]].note;
          }
          if (noteData) {
            if (noteData.type === 'video') noteIsVideo = true;
            title = noteData.title || noteData.desc || '';
            if (noteData.user) {
              authorName = noteData.user.nickname || noteData.user.nickName || '';
              authorAvatar = cleanUrl(noteData.user.avatar || noteData.user.headUrl || '');
              authorId = noteData.user.userId || noteData.user.user_id || '';
            }
            if (noteData.cover) cover = noteData.cover.urlDefault || noteData.cover.url || '';
            if (noteData.video) {
              if (noteData.video.consumer && noteData.video.consumer.originVideoKey) {
                videoUrl = 'https://sns-video-hw.xhscdn.com/' + noteData.video.consumer.originVideoKey;
              }
              if (!videoUrl) videoUrl = pickBestXhsVideo(noteData.video);
            }
            if (noteData.imageList && noteData.imageList.length) {
              noteData.imageList.forEach(function(img) {
                var iu = img.urlDefault || img.url || '';
                if (iu) images.push(dewatermarkXhsImage(iu));
                if (img.livePhoto && img.stream) {
                  var lpUrl = pickBestXhsVideo({ media: img.stream });
                  if (lpUrl) livePhotos.push(lpUrl);
                }
              });
            }
          }
        } catch (e) {}
      }
    }
  }

  if (!videoUrl) {
    var muRe = /"master_url"\s*:\s*"([^"]+)"/g;
    var muMatch, best = '', bestType = 0;
    while ((muMatch = muRe.exec(html)) !== null) {
      var mu = cleanUrl(muMatch[1]);
      var tm = mu.match(/_(\d+)\.mp4/);
      if (tm) { var t = parseInt(tm[1]); if (t > bestType) { bestType = t; best = mu; } }
    }
    videoUrl = best;
  }

  if (!videoUrl && !images.length) return fail('未提取到小红书内容(htmlLen=' + html.length + ')');

  var ret = {
    type: noteIsVideo || videoUrl ? 'video' : 'image',
    title: title,
    author: { name: authorName, id: String(authorId || ''), avatar: authorAvatar },
    cover: cover,
    url: videoUrl,
    images: images,
  };
  if (livePhotos.length) ret.videoList = livePhotos;
  return ok('xiaohongshu', ret);
}

function pickBestXhsVideo(videoObj) {
  var candidates = [];
  if (videoObj.mediaV2) {
    try {
      var mv2 = typeof videoObj.mediaV2 === 'string' ? JSON.parse(videoObj.mediaV2) : videoObj.mediaV2;
      if (mv2 && mv2.stream) {
        Object.keys(mv2.stream).forEach(function(codec) {
          (mv2.stream[codec] || []).forEach(function(s) {
            candidates.push({ type: s.stream_type || 0, url: s.master_url || s.masterUrl || '', backup: s.backup_urls || s.backupUrls || [] });
          });
        });
      }
    } catch (e) {}
  }
  if (videoObj.media && videoObj.media.stream) {
    var s = videoObj.media.stream;
    ['h264', 'h265', 'h266', 'av1'].forEach(function(codec) {
      (s[codec] || []).forEach(function(x) {
        candidates.push({ type: x.streamType || x.stream_type || 0, url: x.masterUrl || x.master_url || x.url || '', backup: x.backupUrls || x.backup_urls || [] });
      });
    });
  }
  if (!candidates.length) return '';
  candidates.sort(function(a, b) { return b.type - a.type; });
  var url = cleanUrl(candidates[0].url);
  if (!url && candidates[0].backup && candidates[0].backup.length) url = cleanUrl(candidates[0].backup[0]);
  return url;
}

function dewatermarkXhsImage(u) {
  u = cleanUrl(u);
  if (u.indexOf('sns-webpic-qc.xhscdn.com') >= 0) {
    var m = u.match(/\/(\d+g[^!\/]+)/);
    if (m) return 'https://ci.xiaohongshu.com/' + m[1] + '?imageView2/2/w/0/format/jpg/v3&c=v1';
  }
  return u;
}

// ========== 快手解析 ==========

function ksDecode(s) {
  if (!s) return s;
  try {
    return String(s)
      .replace(/\\u([0-9a-fA-F]{4})/g, function(_, h) { return String.fromCharCode(parseInt(h, 16)); })
      .replace(/&amp;/g, '&');
  } catch (e) { return s; }
}

async function parseKuaishou(originalUrl) {
  var realUrl = await resolveRedirect(originalUrl);
  var html = await fetchHtml(realUrl, { Referer: 'https://www.kuaishou.com/' });

  var title = '', cover = '', videoUrl = '', authorName = '', authorId = '', authorAvatar = '', images = [];

  var vidPatterns = [
    /"srcUrl"\s*:\s*"([^"]+)"/,
    /"playUrl"\s*:\s*"([^"]+)"/,
    /"url"\s*:\s*"([^"]*\.(?:mp4|m3u8)[^"]*)"/,
  ];
  for (var vi = 0; vi < vidPatterns.length; vi++) {
    var vm = html.match(vidPatterns[vi]);
    if (vm) { videoUrl = cleanUrl(vm[1]); break; }
  }
  if (!videoUrl) {
    var mp4Re = /(https?:\/\/[^"']*(?:kwimgs|kwaicdn|gifshow)[^"']*\.mp4[^"']*)/g;
    var mp4Match;
    while ((mp4Match = mp4Re.exec(html)) !== null) { videoUrl = cleanUrl(mp4Match[1]); break; }
  }

  var initMatch = html.match(/window\.INIT_STATE\s*=\s*(\{[\s\S]*?\});/);
  if (initMatch) {
    var ir = initMatch[1];
    var u1 = ir.match(/"userId"\s*:\s*"?(\d{5,15})"?/); if (u1) authorId = u1[1];
    var n1 = ir.match(/"userName"\s*:\s*"([^"]+)"/); if (n1) authorName = ksDecode(n1[1]);
    var h1 = ir.match(/"headUrl"\s*:\s*"([^"]+)"/) || ir.match(/"avatar"\s*:\s*"([^"]+)"/); if (h1) authorAvatar = cleanUrl(h1[1]);
  }
  if (!authorId) { var u2 = html.match(/"userId"\s*:\s*"?(\d{5,15})"?/); if (u2) authorId = u2[1]; }
  if (!authorName) {
    var n2 = html.match(/"userName"\s*:\s*"([^"]+)"/) || html.match(/"nickname"\s*:\s*"([^"]+)"/);
    if (n2) authorName = ksDecode(n2[1]);
  }
  if (!authorAvatar) {
    var h2 = html.match(/"headUrl"\s*:\s*"([^"]+)"/) || html.match(/"avatar"\s*:\s*"([^"]+)"/);
    if (h2) authorAvatar = cleanUrl(h2[1]);
  }

  var capM = html.match(/"caption"\s*:\s*"([^"]*)"/);
  if (capM) title = ksDecode(capM[1]);
  if (!title) { var ogT = html.match(/<meta[^>]*property="og:title"[^>]*content="([^"]+)"/); if (ogT) title = ogT[1]; }

  var imgTag = html.match(/<img[^>]*class="image"[^>]*src="([^"]+)"/);
  if (imgTag) cover = imgTag[1];
  if (!cover) { var ogI = html.match(/<meta[^>]*property="og:image"[^>]*content="([^"]+)"/); if (ogI) cover = ogI[1]; }
  if (!cover) { var cu = html.match(/"coverUrl"\s*:\s*"([^"]+)"/); if (cu) cover = cleanUrl(cu[1]); }
  if (!cover) { var upic = html.match(/https?:\/\/[^"']*yximgs\.com\/upic\/[^"']+\.jpg[^"']*/i); if (upic) cover = upic[0].replace(/&amp;/g, '&'); }

  var imgRe = /(https?:\/\/[^"']*yximgs\.com\/upic\/[^"']+\.jpg[^"']*)/g;
  var imgMatch, imgSet = {};
  while ((imgMatch = imgRe.exec(html)) !== null) {
    var iu = imgMatch[1].replace(/&amp;/g, '&');
    imgSet[iu.split('?')[0]] = iu;
  }
  images = Object.keys(imgSet).map(function(k) { return imgSet[k]; });

  var encMatch = realUrl.match(/userId=([^&]+)/);
  var authorUrl = encMatch ? 'https://www.kuaishou.com/profile/' + decodeURIComponent(encMatch[1]) : '';

  if (!videoUrl && !images.length) return fail('未提取到快手内容');
  return ok('kuaishou', {
    type: videoUrl ? 'video' : 'image',
    title: title,
    author: { name: authorName, id: authorId, avatar: authorAvatar, url: authorUrl },
    cover: cover,
    url: videoUrl,
    images: images,
  });
}

// ========== HTTP 服务器 ==========

const http = require('http');
const PORT = process.env.PORT || 3000;

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const targetUrl = url.searchParams.get('url');

    if (!targetUrl) {
      res.end(JSON.stringify({ code: 400, msg: '缺少url参数' }));
      return;
    }

    const platform = detectPlatform(targetUrl);
    let result;
    if (platform === 'kuaishou') result = await parseKuaishou(targetUrl);
    else if (platform === 'xiaohongshu') result = await parseXiaohongshu(targetUrl);
    else result = fail('不支持的平台', 400);

    res.end(JSON.stringify(result));
  } catch (e) {
    res.end(JSON.stringify(fail('解析异常: ' + e.message)));
  }
});

server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
