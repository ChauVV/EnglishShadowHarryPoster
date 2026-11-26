'use client';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import LessonSkeleton from '../../../components/LessonSkeleton';
import YouTubePlayer from '../../../components/YouTubePlayer';
import { downloadLesson, findLesson, uploadLesson } from '../../../lib/driveSync';
import { readyFeatured } from '../../../lib/featuredVideos';
import { errorMessage, setFlash } from '../../../lib/ytFlash';
import { authHeader, ensureSession, freshAuthHeader, signIn } from '../../../lib/googleAuth';
import { useI18n } from '../../../lib/i18n';
import { errorText } from '../../../lib/i18nYoutube';
import { SEG_VERSION, buildSentences, extractVideoId, mergeSentences, resplitSentences, shiftLines } from '../../../lib/youtube';
import { clearKey, getKey, isValidKeyFormat, loadLesson, loadRaw, markDriveSeen, nextResetLabel, saveLesson, saveQuota, saveRaw } from '../../../lib/ytClient';

const WINDOW = 250; // số dòng phụ đề gửi AI mỗi lần (bài dài thì chia thành nhiều lần chạy song song)
const MIN_WINDOW = 60; // lần gọi nhỏ hơn mức này thì không chia nhỏ thêm
const CONCURRENCY = 3;
const MAX_AUTO_RETRIES = 3; // tự thử lại khi AI lỗi tạm thời
const SYNC_DELAY_MS = 2500;
const UPGRADE_RETRY_MS = 60 * 60 * 1000; // bài cũ đã đủ nội dung mà AI lỗi: một tiếng sau mới thử nâng cấp lại
const TRANSIENT_CODES = ['GEMINI', 'BAD_OUTPUT', 'USAGE', 'TOO_MANY'];
const FATAL_CODES = ['NO_LOGIN', 'NO_GEMINI', 'DAILY_LIMIT'];

export default function WatchClient() {
  const { t } = useI18n();
  const params = useSearchParams();
  const videoId = extractVideoId(params.get('v'));
  if (!videoId) return <Message>{t.yt.invalidLink}</Message>;
  // key={videoId}: đổi video thì dựng lại toàn bộ trạng thái. &export=1: hiện nút tải bài học ra file JSON (để làm bài dịch sẵn)
  return <Lesson key={videoId} videoId={videoId} exportMode={params.get('export') === '1'} />;
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Phụ đề gốc đã lưu: bản lưu trước khi bù độ trễ (không có cờ shifted) thì bù lại cho đúng
const rawLines = (raw) => (raw.shifted ? raw.segments : shiftLines(raw.segments));

// Lỗi và ghi chú được lưu dưới dạng mã/số (không phải chữ), để đổi ngôn ngữ thì chữ đổi theo ngay
const noteMessage = (y, n) => (!n ? '' : n.seconds ? y.noteBusy(n.seconds) : y.noteWait);

function Lesson({ videoId, exportMode }) {
  const router = useRouter();
  const { t } = useI18n();
  const y = t.yt;
  const [title, setTitle] = useState('');
  const [sentences, setSentences] = useState([]); // phần đang HIỂN THỊ; bản đầy đủ nằm trong sentencesRef
  const [shown, setShown] = useState(false); // đã hiện phụ đề lần đầu chưa (trước đó chỉ hiện khung chờ)
  const [phase, setPhase] = useState('loading'); // loading | login | translating | ready | error
  const [error, setError] = useState(null); // { code, fallback } hoặc { limit }
  const [translateFailed, setTranslateFailed] = useState(false);
  const [usage, setUsage] = useState(null);
  const [note, setNote] = useState(null); // { wait: true } hoặc { seconds }
  const [attempt, setAttempt] = useState(0); // tăng lên để chạy lại sau khi đăng nhập
  const [builtIn, setBuiltIn] = useState(false); // bài dịch sẵn đi kèm app (không thuộc danh sách của người dùng, không xóa được)
  const sentencesRef = useRef([]);
  const titleRef = useRef('');
  const metaRef = useRef({ v: SEG_VERSION });
  const runId = useRef(0);
  const [sync] = useState(() => ({ timer: null }));

  // Đẩy bài lên Drive của người dùng (nếu đã đăng nhập và cấp quyền), gộp nhiều lần lưu liên tiếp thành một
  const syncNow = useCallback(async () => {
    sync.timer = null;
    const session = await ensureSession();
    if (!session?.drive || sentencesRef.current.length === 0) return;
    uploadLesson(session.token, videoId, { title: titleRef.current, sentences: sentencesRef.current, ...metaRef.current })
      .then(() => markDriveSeen([videoId]))
      .catch(() => {});
  }, [sync, videoId]);

  // Cập nhật bản đầy đủ và lưu lại; display = true thì hiện lên màn hình
  const commit = useCallback(
    (next, { title: nextTitle = titleRef.current, meta = metaRef.current, display = true } = {}) => {
      sentencesRef.current = next;
      titleRef.current = nextTitle;
      metaRef.current = meta;
      setTitle(nextTitle);
      if (display) {
        setSentences(next);
        setShown(true);
      }
      saveLesson(videoId, { title: nextTitle, sentences: next, ...meta });
      clearTimeout(sync.timer);
      sync.timer = setTimeout(syncNow, SYNC_DELAY_MS);
    },
    [videoId, sync, syncNow],
  );

  // Rời trang: đẩy ngay bản mới nhất lên Drive nếu còn đang chờ
  useEffect(
    () => () => {
      if (sync.timer) {
        clearTimeout(sync.timer);
        syncNow();
      }
    },
    [sync, syncNow],
  );

  // Nhờ AI cắt lời thoại thành câu ngắn (theo dấu chấm; câu dài cắt sau dấu phẩy), thêm dấu câu và dịch đúng từng câu.
  // lines = [{ start, end, text }] (dòng phụ đề gốc, hoặc các đoạn của bài đã lưu).
  // Bài dài được chia thành nhiều cửa sổ chạy song song. Cửa sổ quá lớn / chạy quá giờ thì tự chia đôi; AI lỗi tạm thời thì tự thử lại.
  // -> { sentences, failed, failure } hoặc null nếu đã bị hủy. Cửa sổ nào lỗi hẳn thì giữ bản tiếng Anh chưa dịch của cửa sổ đó.
  const processLines = useCallback(
    async (id, inputLines) => {
      // Bài cũ có "câu" rất dài (hàng trăm ký tự): chia nhỏ thành các dòng ngắn trước khi gửi, vì máy chủ từ chối dòng quá dài
      const lines = resplitSentences(inputLines.map(({ start, end, text }) => ({ start, end, text })), { maxChars: 100 }).map(({ start, end, text }) => ({ start, end, text }));
      let stop = false; // gặp lỗi không thể tự khắc phục (hết phiên, hết lượt...) thì không gọi thêm

      async function runRange(a, b) {
        const part = lines.slice(a, b);
        let failures = 0;
        for (;;) {
          if (id !== runId.current) return { cancelled: true };
          const res = await postJson('/api/youtube/process', { mode: 'segment', videoId, lines: part.map((l) => l.text) }, await freshAuthHeader()).catch(() => ({
            ok: false,
            data: {},
            status: 0,
          }));
          if (id !== runId.current) return { cancelled: true };
          if (res.data.usage) setUsage(res.data.usage);
          if (res.ok) return { sentences: buildSentences(part, res.data.pieces), failed: false };

          const { code, upstreamStatus } = res.data;
          console.warn('[youtube] xử lý AI lỗi', { status: res.status, code, upstreamStatus, detail: res.data.detail, lines: part.length });
          // AI trả sai hoặc chạy quá giờ (cửa sổ quá lớn): chia đôi rồi làm lần lượt
          const tooBig = code === 'BAD_OUTPUT' || (code === 'GEMINI' && !upstreamStatus) || (!code && res.status >= 500);
          if (tooBig && part.length > MIN_WINDOW) {
            setNote({ wait: true });
            const mid = a + Math.ceil(part.length / 2);
            const first = await runRange(a, mid);
            if (first.cancelled) return first;
            const second = await runRange(mid, b);
            if (second.cancelled) return second;
            return { sentences: [...first.sentences, ...second.sentences], failed: first.failed || second.failed, failure: first.failure ?? second.failure };
          }
          // Lỗi tạm thời (quá tải, mất mạng...): chờ rồi thử lại, nghe theo thời gian Google yêu cầu nếu có
          const transient = TRANSIENT_CODES.includes(code) || (!code && (res.status === 0 || res.status >= 500));
          if (transient && failures < MAX_AUTO_RETRIES) {
            const wait = Math.min(45, res.data.retryAfter ?? 2 ** (failures + 1));
            setNote({ seconds: Math.ceil(wait) });
            await sleep(wait * 1000);
            if (id !== runId.current) return { cancelled: true };
            setNote(null);
            failures++;
            continue;
          }
          if (FATAL_CODES.includes(code)) stop = true;
          return { sentences: mergeSentences(part), failed: true, failure: { code, message: res.data.message } };
        }
      }

      const ranges = [];
      for (let a = 0; a < lines.length; a += WINDOW) ranges.push([a, Math.min(lines.length, a + WINDOW)]);
      const results = new Array(ranges.length);
      let nextRange = 0;
      async function worker() {
        while (nextRange < ranges.length) {
          const k = nextRange++;
          const [a, b] = ranges[k];
          results[k] = stop ? { sentences: mergeSentences(lines.slice(a, b)), failed: true } : await runRange(a, b);
          if (results[k].cancelled) return;
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ranges.length) }, worker));
      if (id !== runId.current || results.some((r) => !r || r.cancelled)) return null;
      return {
        sentences: results.flatMap((r) => r.sentences),
        failed: results.some((r) => r.failed),
        failure: results.find((r) => r.failure)?.failure,
      };
    },
    [videoId],
  );

  // Kết quả xử lý xong: lưu, hiện phụ đề kèm bản dịch (hoặc báo lỗi và hiện nút "Dịch lại" nếu có phần chưa dịch được)
  const finish = useCallback(
    (outcome, nextTitle = titleRef.current) => {
      setNote(null);
      commit(outcome.sentences, { title: nextTitle, meta: { v: SEG_VERSION } });
      if (outcome.failed) {
        setTranslateFailed(true);
        setError({ code: outcome.failure?.code === 'NO_LOGIN' ? 'sessionExpired' : outcome.failure?.code });
      }
      setPhase('ready');
    },
    [commit],
  );

  // Xóa bài từ trang chi tiết: hủy việc đang dịch dở và việc đẩy lên Drive đang chờ (nếu không bài vừa xóa sẽ được lưu lại), xóa xong về trang chủ
  const beforeDelete = useCallback(() => {
    runId.current += 1;
    clearTimeout(sync.timer);
    sync.timer = null;
  }, [sync]);
  const afterDelete = useCallback(() => router.push('/'), [router]);

  // "Dịch lại": chỉ hiện khi tự thử lại vẫn lỗi. Hết phiên đăng nhập thì mở cửa sổ đăng nhập rồi làm tiếp.
  const retryTranslate = useCallback(async () => {
    const session = (await ensureSession()) ?? (await signIn().catch(() => null));
    if (!session) return;
    const id = runId.current;
    setTranslateFailed(false);
    setPhase('translating');
    const lines = sentencesRef.current.map(({ start, end, text }) => ({ start, end, text }));
    const outcome = await processLines(id, lines);
    if (outcome) finish(outcome);
  }, [processLines, finish]);

  // Không tạo được bài: về trang chủ và hiện popup cảnh báo thay vì trang trống.
  // Riêng hết lượt dịch thì về trang hồ sơ (có số lượt còn lại, giờ làm mới và nút nâng cấp key).
  useEffect(() => {
    if (phase !== 'error') return;
    setFlash(error);
    router.replace(error?.limit || error?.code === 'QUOTA' || error?.code === 'DAILY_LIMIT' ? '/profile' : '/');
  }, [phase, error, router]);

  // Hiện số lượt dịch đã dùng hôm nay ngay cả khi mở lại bài đã lưu (lúc đó không có lần gọi AI nào trả số này về)
  useEffect(() => {
    let cancelled = false;
    ensureSession()
      .then((session) => (session ? fetch('/api/youtube/usage', { headers: authHeader(session) }) : null))
      .then((r) => (r?.ok ? r.json() : null))
      .then((u) => !cancelled && u && setUsage((prev) => prev ?? u))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const id = ++runId.current;

    const fail = (message) => {
      setError(message);
      setPhase('error');
    };

    // Có sẵn bài (trên máy hoặc từ Drive). Bài đã chia câu chuẩn và dịch đủ thì hiện ngay; bài cũ hoặc còn thiếu thì
    // tự xử lý lại bằng AI (hiện khung chờ) rồi mới hiện, không tốn lượt lấy phụ đề.
    async function openLesson(lesson) {
      const complete = lesson.sentences.every((s) => s.vi);
      const current = (lesson.v ?? 1) >= SEG_VERSION;
      const raw = loadRaw(videoId);
      const snoozed = lesson.skipUntil > Date.now(); // vừa nâng cấp thất bại, chưa thử lại ngay
      titleRef.current = lesson.title ?? videoId;
      setTitle(titleRef.current);
      if (complete && (current || snoozed)) {
        sentencesRef.current = lesson.sentences;
        metaRef.current = { v: lesson.v, skipUntil: lesson.skipUntil };
        setSentences(lesson.sentences);
        setShown(true);
        setPhase('ready');
        return;
      }

      // Bài đủ nội dung, chỉ lệch thời gian nhẹ và không còn phụ đề gốc để canh lại: chỉ dịch mốc thời gian, không cần gọi AI
      if (complete && (lesson.v ?? 1) >= 3 && !raw) {
        commit(shiftLines(lesson.sentences), { meta: { v: SEG_VERSION } });
        setPhase('ready');
        return;
      }

      setPhase('translating');
      await ensureSession().catch(() => null); // làm mới phiên đăng nhập im lặng nếu hết hạn
      if (id !== runId.current) return;
      // Có phụ đề gốc thì dùng (canh thời gian chính xác nhất); không thì dùng các đoạn của bài đã lưu
      const base = lesson.sentences.map(({ start, end, text }) => ({ start, end, text }));
      const lines = raw ? rawLines(raw) : (lesson.v ?? 1) < SEG_VERSION ? shiftLines(base) : base;
      const outcome = await processLines(id, lines);
      if (!outcome) return;
      if (outcome.failed && complete) {
        // Bài cũ đã dịch đủ mà AI đang lỗi: giữ nguyên bản cũ, không báo lỗi, một lúc sau mới thử nâng cấp lại
        setNote(null);
        commit(lesson.sentences, { meta: { v: lesson.v, skipUntil: Date.now() + UPGRADE_RETRY_MS } });
        setPhase('ready');
        return;
      }
      finish(outcome);
    }

    // Trả về { title, segments }, hoặc null nếu đã chuyển trang / báo lỗi
    async function getTranscript() {
      const saved = loadRaw(videoId);
      if (saved) return { ...saved, segments: rawLines(saved) };

      // Chưa có key lấy phụ đề: sang màn hình hướng dẫn tạo key
      const key = getKey();
      if (!isValidKeyFormat(key)) {
        router.replace(`/youtube/key?v=${videoId}`);
        return null;
      }

      // Kiểm tra trước còn lượt dịch hôm nay không, tránh tốn lượt lấy phụ đề rồi mới bị từ chối
      const current = await fetch('/api/youtube/usage', { headers: await freshAuthHeader() })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (id !== runId.current) return null;
      if (current) {
        setUsage(current);
        if (current.used >= current.limit) {
          fail({ limit: current.limit });
          return null;
        }
      }

      const res = await postJson('/api/youtube/transcript', { url: videoId }, { 'x-transcript-key': key }).catch(() => null);
      if (id !== runId.current) return null;
      if (!res) {
        fail({ code: 'network' });
        return null;
      }
      if (res.data.quota) saveQuota(res.data.quota);
      if (!res.ok) {
        console.warn('[youtube] lấy phụ đề lỗi', { status: res.status, code: res.data.code });
        if (res.data.code === 'BAD_KEY' || res.data.code === 'NO_KEY') {
          clearKey();
          router.replace(`/youtube/key?v=${videoId}&reason=invalid`);
          return null;
        }
        fail({ code: res.data.code, fallback: 'transcriptFailed' });
        return null;
      }
      const result = { title: res.data.title ?? videoId, segments: res.data.segments, shifted: true }; // máy chủ đã bù độ trễ khi đọc phụ đề
      saveRaw(videoId, result);
      return result;
    }

    async function run() {
      // 1. Bài đã có trên máy
      const cached = loadLesson(videoId);
      if (cached) return openLesson(cached);

      // 1b. Video gợi ý đã có bài dịch sẵn đi kèm app: mở ngay, không cần đăng nhập, không tốn lượt, không lưu vào máy
      if (readyFeatured(videoId)) {
        const prebuilt = await fetch(`/featured-lessons/${videoId}.json`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        if (id !== runId.current) return;
        if (Array.isArray(prebuilt?.sentences) && prebuilt.sentences.length > 0) {
          titleRef.current = prebuilt.title ?? videoId;
          sentencesRef.current = prebuilt.sentences;
          setTitle(titleRef.current);
          setSentences(prebuilt.sentences);
          setShown(true);
          setBuiltIn(true);
          setPhase('ready');
          return;
        }
        // Không đọc được file dịch sẵn: tạo bài như video bình thường
      }

      // 2. Cần đăng nhập Google (để giới hạn lượt dịch theo người và đồng bộ Drive)
      const session = await ensureSession();
      if (id !== runId.current) return;
      if (!session) return setPhase('login');

      // 3. Bài đã tạo ở thiết bị khác: lấy từ Drive của người dùng, không tốn lượt nào
      if (session.drive) {
        try {
          const hit = await findLesson(session.token, videoId);
          const data = hit && (await downloadLesson(session.token, hit.fileId));
          if (id !== runId.current) return;
          if (Array.isArray(data?.sentences) && data.sentences.length > 0) {
            markDriveSeen([videoId]); // bài này chắc chắn đang có trên Drive
            saveLesson(videoId, data);
            return openLesson(data);
          }
        } catch {
          // Drive lỗi tạm thời: bỏ qua, tạo bài mới như bình thường
        }
      }

      // 4. Lấy phụ đề: dùng lại bản đã lấy trước đó nếu có, không thì gọi dịch vụ (tốn 1 lượt của key người dùng)
      const transcript = await getTranscript();
      if (!transcript) return;

      // 5. Nhờ AI cắt câu và dịch; trong lúc chờ chỉ hiện khung chờ
      titleRef.current = transcript.title;
      setTitle(transcript.title);
      setPhase('translating');
      const outcome = await processLines(id, transcript.segments);
      if (!outcome) return;
      finish(outcome, transcript.title);
    }

    run();
    return () => {
      runId.current = id + 1; // hủy lượt chạy đang dở khi rời trang
    };
  }, [videoId, router, commit, processLines, finish, attempt]);

  if (phase === 'login') {
    return (
      <Message>
        <span className="block text-slate-700 dark:text-slate-300">{y.loginPrompt}</span>
        <button
          type="button"
          onClick={() => signIn().then((s) => s && setAttempt((n) => n + 1)).catch((e) => { setError({ code: e.code, fallback: 'signInFailed' }); setPhase('error'); })}
          className="mt-4 h-11 rounded-xl bg-emerald-500 px-6 text-sm font-semibold text-white hover:bg-emerald-600 transition"
        >
          {y.signIn}
        </button>
        <Link href="/youtube" className="mt-3 block text-emerald-700 dark:text-emerald-300 underline">
          {y.back}
        </Link>
      </Message>
    );
  }
  if (phase === 'error') return null; // đang chuyển về trang chủ để hiện popup cảnh báo (effect ở trên)
  if (phase === 'loading') return <LessonSkeleton caption={y.loadingTranscript} />;

  // Tải bài học đã dịch xong ra file <id>.json (chỉ khi mở link có &export=1)
  const exportLesson = () => {
    const data = { title: titleRef.current, sentences: sentencesRef.current, v: metaRef.current.v ?? SEG_VERSION };
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
    link.download = `${videoId}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  const translating = phase === 'translating';
  const done = sentences.filter((s) => s.vi).length;
  const noteText = noteMessage(y, note);
  const status = translateFailed
    ? { text: y.failedStatus(errorMessage(y, error), done, sentences.length), retry: true }
    : translating
      ? { text: `${y.translating}${noteText ? ` · ${noteText}` : '...'}` }
      : null;

  return (
    <YouTubePlayer
      videoId={videoId}
      title={title}
      sentences={sentences}
      status={status}
      usage={usage}
      pending={translating && !shown}
      translating={translating}
      onRetryTranslate={retryTranslate}
      onBeforeDelete={beforeDelete}
      onDeleted={afterDelete}
      builtIn={builtIn}
      onExport={exportMode && !builtIn && !translating && sentences.length > 0 && sentences.every((s) => s.vi) ? exportLesson : null}
    />
  );
}

function Message({ children }) {
  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 px-4 text-center text-sm text-slate-500 dark:text-slate-400">
      <div className="max-w-md">{children}</div>
    </div>
  );
}
