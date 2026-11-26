'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { FaYoutube } from 'react-icons/fa';
import { FiClock } from 'react-icons/fi';
import DeleteLessonButton from '../../components/DeleteLessonButton';
import SiteHeader from '../../components/SiteHeader';
import { authHeader, useGoogleUser } from '../../lib/googleAuth';
import { useI18n } from '../../lib/i18n';
import { formatTime } from '../../lib/sentences';
import { useGenerateLesson } from '../../lib/useGenerateLesson';
import { useYouTubeLessons } from '../../lib/useYouTubeLessons';
import { useTurnsLeft } from '../../lib/ytClient';

export default function YouTubeHome() {
  const { t } = useI18n();
  const y = t.yt;
  const { url, setUrl, error, busy, generate } = useGenerateLesson();
  const user = useGoogleUser();
  const lessons = useYouTubeLessons();
  const [usage, setUsage] = useState(null);
  const turns = useTurnsLeft(usage);

  // Sau khi đăng nhập: lấy số video đã dịch hôm nay
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    fetch('/api/youtube/usage', { headers: authHeader(user) })
      .then((r) => (r.ok ? r.json() : null))
      .then((u) => !cancelled && u && setUsage(u))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user]);

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <SiteHeader />

      <main className="max-w-3xl mx-auto px-4 py-10">
        <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.18em] text-emerald-600 dark:text-emerald-400">
          <FaYoutube className="h-6 w-6 text-[#FF0000]" aria-hidden="true" />
          {y.eyebrow}
        </p>
        <h1 className="font-display mt-1 text-3xl font-semibold tracking-tight">{y.heading}</h1>
        <p className="mt-2 text-slate-600 dark:text-slate-300">
          {y.intro}
        </p>

        <form onSubmit={generate} className="mt-6 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 shadow-sm">
          <label htmlFor="yt-url" className="text-sm font-medium">
            Link YouTube
          </label>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <input
              id="yt-url"
              type="text"
              inputMode="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://www.youtube.com/watch?v=..."
              autoComplete="off"
              className="h-11 min-w-0 flex-1 rounded-xl border border-slate-300 dark:border-slate-700 px-3 text-sm focus:border-emerald-500 focus:outline-2 focus:outline-emerald-400/30"
            />
            <button
              type="submit"
              disabled={busy}
              className="h-11 rounded-xl bg-emerald-500 px-6 text-sm font-semibold text-white hover:bg-emerald-600 disabled:opacity-60 transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
            >
              {t.generate}
            </button>
          </div>
          {error && (
            <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
          <ul className="mt-3 space-y-1 text-xs text-slate-500 dark:text-slate-400">
            <li>
              {user
                ? y.turnsNote(turns?.remaining ?? '–', turns?.limit ?? 10)
                : y.loggedOutNote}
            </li>
            {user && !user.drive && (
              <li className="text-amber-700 dark:text-amber-300">{y.noDriveNote}</li>
            )}
          </ul>
        </form>

        {lessons.length > 0 && (
          <section className="mt-10" aria-labelledby="recent-title">
            <h2 id="recent-title" className="font-display text-xl font-semibold">
              {y.createdLessons}
            </h2>
            <ul className="mt-3 grid gap-2">
              {lessons.map((l) => (
                <li key={l.id} className="relative">
                  <Link
                    href={`/youtube/watch?v=${l.id}`}
                    className="group flex items-center gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2 pr-14 transition hover:border-emerald-400 hover:shadow-sm"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={`https://i.ytimg.com/vi/${l.id}/mqdefault.jpg`} alt="" loading="lazy" className="aspect-video w-28 shrink-0 rounded-lg bg-slate-200 dark:bg-slate-700 object-cover" />
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] font-semibold group-hover:text-emerald-700 dark:group-hover:text-emerald-300">{l.title}</span>
                      {l.seconds > 0 && (
                        <span className="flex items-center gap-1 text-xs tabular-nums text-slate-500 dark:text-slate-400">
                          <FiClock className="h-3 w-3" aria-hidden="true" />
                          {formatTime(l.seconds)}
                        </span>
                      )}
                    </span>
                  </Link>
                  <DeleteLessonButton
                    id={l.id}
                    title={l.title}
                    className="absolute right-3 top-1/2 -translate-y-1/2 bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 hover:bg-red-600 hover:text-white"
                  />
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>
    </div>
  );
}
