'use client';
import { useEffect, useMemo, useState } from 'react';
import { LESSON_DELETED_EVENT } from './deleteLesson';
import { fillMissingSeconds, pushMissingLessons } from './driveBackfill';
import { listLessons } from './driveSync';
import { useGoogleUser } from './googleAuth';
import { sentencesSeconds } from './sentences';
import { loadLesson, setLessonSeconds, useLessonIndex, useLessonSeconds } from './ytClient';

const MIN_REFRESH_MS = 10_000; // đọc lại danh sách Drive nhiều nhất 10 giây một lần

// Các bài YouTube của người dùng: gộp bài lưu trên máy và bài trong Drive (nếu đã đăng nhập), mới nhất đứng đầu.
// -> [{ id, title, count, seconds, savedAt }]  (seconds = thời lượng, 0 nếu chưa biết)
export function useYouTubeLessons() {
  const user = useGoogleUser();
  const local = useLessonIndex();
  const secondsById = useLessonSeconds();
  const [driveState, setDriveState] = useState({ token: null, list: [] }); // danh sách gắn với token đã lấy nó
  const [refreshTick, setRefreshTick] = useState(0); // tăng lên để đọc lại danh sách Drive
  const token = user?.drive ? user.token : null;

  // Quay lại ứng dụng (điện thoại mở lại từ nền, chuyển tab, có mạng lại): đọc lại danh sách để thấy bài vừa tạo ở thiết bị khác.
  // Điện thoại thường tiếp tục trang cũ chứ không tải lại, nên nếu chỉ đọc lúc mở trang thì bài mới không bao giờ hiện.
  useEffect(() => {
    if (!token) return undefined;
    let last = Date.now();
    const refresh = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < MIN_REFRESH_MS) return;
      last = Date.now();
      setRefreshTick((n) => n + 1);
    };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('pageshow', refresh); // trang khôi phục từ bộ nhớ đệm back/forward của Safari
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [token]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    listLessons(token)
      .then((list) => {
        if (cancelled) return;
        setDriveState({ token, list });
        pushMissingLessons(token, list).catch(() => {}); // bài chỉ có trên máy này thì đẩy bù lên Drive
        fillMissingSeconds(token, list).catch(() => {}); // bài Drive từ bản cũ chưa có thời lượng thì tải về tính một lần
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [token, refreshTick]);

  // Bài trên máy lưu từ bản cũ chưa có thời lượng: tính từ nội dung một lần
  useEffect(() => {
    const missing = local.filter((l) => !secondsById[l.id]);
    if (missing.length === 0) return;
    setLessonSeconds(Object.fromEntries(missing.map((l) => [l.id, sentencesSeconds(loadLesson(l.id)?.sentences)])));
  }, [local, secondsById]);

  // Bài vừa bị xóa: bỏ ngay khỏi danh sách Drive đang giữ để không hiện lại trong lúc chờ Drive xóa xong
  useEffect(() => {
    const onDeleted = (e) => setDriveState((s) => ({ ...s, list: s.list.filter((d) => d.videoId !== e.detail) }));
    window.addEventListener(LESSON_DELETED_EVENT, onDeleted);
    return () => window.removeEventListener(LESSON_DELETED_EVENT, onDeleted);
  }, []);

  return useMemo(() => {
    const drive = driveState.token === token ? driveState.list : []; // token đổi (tài khoản khác) thì bỏ danh sách cũ ngay
    const byId = new Map(local.map((l) => [l.id, { id: l.id, title: l.title, count: l.count, seconds: secondsById[l.id] ?? 0, savedAt: l.savedAt }]));
    if (token) {
      // Bài trên máy được ưu tiên; bài chỉ có trong Drive (tạo ở thiết bị khác) được thêm vào
      for (const d of drive) {
        if (!byId.has(d.videoId)) {
          byId.set(d.videoId, { id: d.videoId, title: d.title, count: d.count, seconds: d.seconds || secondsById[d.videoId] || 0, savedAt: d.savedAt });
        }
      }
    }
    return [...byId.values()].sort((a, b) => b.savedAt - a.savedAt);
  }, [local, driveState, token, secondsById]);
}
