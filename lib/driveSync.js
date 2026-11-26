// Đồng bộ bài đã tạo vào thư mục riêng của app trong Google Drive của người dùng (appDataFolder).
// Mỗi bài là một file "yt-<videoId>.json"; tiêu đề và số câu nằm trong appProperties để liệt kê mà không phải tải file.
import { sentencesSeconds } from './sentences';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const NAME_RE = /^yt-([\w-]{11})\.json$/;

async function call(token, url, init = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...init.headers } });
  if (!res.ok) throw new Error(`Drive ${res.status}`);
  return res;
}

// appProperties giới hạn 124 byte cho mỗi cặp khóa+giá trị -> cắt theo byte để không lỗi với tiếng Việt
function fitBytes(text, max) {
  const encoder = new TextEncoder();
  let out = text;
  while (out && encoder.encode(out).length > max) out = out.slice(0, -1);
  return out;
}

const toEntry = (f) => ({
  videoId: f.name.match(NAME_RE)[1],
  fileId: f.id,
  title: f.appProperties?.title || f.name.match(NAME_RE)[1],
  count: Number(f.appProperties?.count ?? 0),
  seconds: Number(f.appProperties?.seconds ?? 0), // 0 = file lưu từ bản cũ, chưa ghi thời lượng
  savedAt: Date.parse(f.modifiedTime) || 0,
});

async function list(token, q) {
  const entries = [];
  let pageToken;
  do {
    const url = new URL(`${API}/files`);
    url.search = new URLSearchParams({
      spaces: 'appDataFolder',
      q: q ? `${q} and trashed = false` : 'trashed = false',
      fields: 'nextPageToken,files(id,name,modifiedTime,appProperties)',
      pageSize: '200',
      ...(pageToken ? { pageToken } : {}),
    });
    const data = await (await call(token, url)).json();
    for (const f of data.files ?? []) if (NAME_RE.test(f.name)) entries.push(toEntry(f));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return entries;
}

// Không lọc theo tên trong truy vấn: thư mục ứng dụng chỉ có file của app, NAME_RE đã lọc ra các file bài học, và truy vấn tìm theo tên
// dựa vào chỉ mục tìm kiếm của Drive nên có thể chưa thấy file vừa tạo.
export const listLessons = (token) => list(token);

export async function findLesson(token, videoId) {
  return (await list(token, `name = 'yt-${videoId}.json'`))[0] ?? null;
}

export async function downloadLesson(token, fileId) {
  return (await call(token, `${API}/files/${fileId}?alt=media`)).json();
}

// Tạo mới hoặc ghi đè bài của video này
export async function uploadLesson(token, videoId, { title, sentences, ...extra }) {
  const existing = await findLesson(token, videoId);
  const metadata = {
    name: `yt-${videoId}.json`,
    appProperties: { title: fitBytes(title ?? videoId, 100), count: String(sentences.length), seconds: String(sentencesSeconds(sentences)) },
    ...(existing ? {} : { parents: ['appDataFolder'] }),
  };
  const boundary = `yt${Math.random().toString(36).slice(2)}`;
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ title, sentences, ...extra })}\r\n` +
    `--${boundary}--`;
  const url = existing ? `${UPLOAD}/files/${existing.fileId}?uploadType=multipart` : `${UPLOAD}/files?uploadType=multipart`;
  await call(token, url, {
    method: existing ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
}

// Xóa mọi file của bài này trong thư mục ứng dụng trên Drive của người dùng
export async function deleteLessonFiles(token, videoId) {
  const entries = await list(token, `name = 'yt-${videoId}.json'`);
  await Promise.all(entries.map((e) => call(token, `${API}/files/${e.fileId}`, { method: 'DELETE' })));
}

// ---- ảnh đại diện (một file trong thư mục ứng dụng của Drive người dùng) ----
const AVATAR_FILE = 'profile-avatar.jpg';

async function findByName(token, name) {
  const url = new URL(`${API}/files`);
  url.search = new URLSearchParams({
    spaces: 'appDataFolder',
    q: `name = '${name}' and trashed = false`,
    fields: 'files(id)',
    pageSize: '10',
  });
  return (await (await call(token, url)).json()).files ?? [];
}

const blobToDataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

// -> data URL của ảnh đã lưu, hoặc null nếu chưa có
export async function downloadAvatar(token) {
  const [file] = await findByName(token, AVATAR_FILE);
  if (!file) return null;
  const res = await call(token, `${API}/files/${file.id}?alt=media`);
  return blobToDataUrl(await res.blob());
}

export async function uploadAvatar(token, blob) {
  const [existing] = await findByName(token, AVATAR_FILE);
  const metadata = { name: AVATAR_FILE, ...(existing ? {} : { parents: ['appDataFolder'] }) };
  const boundary = `av${Math.random().toString(36).slice(2)}`;
  const CRLF = '\r\n'; // multipart yêu cầu CRLF giữa các phần
  const body = new Blob([
    `--${boundary}${CRLF}Content-Type: application/json; charset=UTF-8${CRLF}${CRLF}${JSON.stringify(metadata)}${CRLF}--${boundary}${CRLF}Content-Type: image/jpeg${CRLF}${CRLF}`,
    blob,
    `${CRLF}--${boundary}--`,
  ]);
  const url = existing ? `${UPLOAD}/files/${existing.id}?uploadType=multipart` : `${UPLOAD}/files?uploadType=multipart`;
  await call(token, url, {
    method: existing ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
}

export async function deleteAvatar(token) {
  const files = await findByName(token, AVATAR_FILE);
  await Promise.all(files.map((f) => call(token, `${API}/files/${f.id}`, { method: 'DELETE' })));
}
