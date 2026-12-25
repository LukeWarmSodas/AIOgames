import { Jd2Downloads } from '../../../components/Jd2Downloads';

export default function DownloadsPage() {
  return (
    <main className="min-h-screen max-w-6xl mx-auto py-8 px-4">
      <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white">Downloads</h1>
      <p className="mt-1 mb-6 text-sm text-slate-600 dark:text-slate-300">
        Everything in the built-in JDownloader, including games you don&apos;t track.
      </p>
      <Jd2Downloads />
    </main>
  );
}
