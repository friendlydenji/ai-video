import { stylePackOf } from "@ys/core/styles";
import { listLibraryCharacters, loadStyleSamples, summarizeSeries } from "@ys/pipeline/light";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { getI18n } from "../../../lib/locale";
import { repo, store } from "../../../lib/server";
import { NewEpisodeForm } from "../../new-episode-form";
import { FootageForm } from "../../footage-form";
import { YoutubeForm } from "../../youtube-form";
import { MotionForm } from "../../motion-form";
import ProductionWorkspace from "../../production/workspace";

export const dynamic = "force-dynamic";

export default async function NewEpisodePage({ searchParams }: { searchParams: Promise<{ series?: string; kind?: string; ai?: string }> }) {
  const [{ t }, params] = await Promise.all([getI18n(), searchParams]);
  const initialSeries = typeof params.series === "string" ? params.series : undefined;
  const footage = params.kind === "footage";
  const youtube = params.kind === "youtube";
  const motion = params.kind === "motion";
  const book = params.kind === "book";
  const topic = !footage && !youtube && !motion && !book;
  const paid = params.ai === "paid" || (params.ai === undefined && !topic && !book);
  const paidTopic = paid && topic ? await paidTopicForm(initialSeries) : undefined;
  const href = (ai: "local" | "paid", kind?: string) => {
    const query = new URLSearchParams({ ai });
    if (initialSeries) query.set("series", initialSeries);
    if (kind) query.set("kind", kind);
    return `/episodes/new?${query}`;
  };
  const tab = (on: boolean) => `rounded-lg px-3 py-1.5 text-sm ${on ? "bg-accent/15 text-accent" : "text-muted hover:text-white"}`;
  const modeCard = (on: boolean) => `rounded-xl border p-4 ${on ? "border-accent bg-accent/10" : "border-line bg-panel hover:border-muted"}`;

  return (
    <div className="grid gap-6">
      <div className="grid gap-3">
        <Link href="/" className="flex w-fit items-center gap-1 text-sm text-muted hover:text-white">
          <ArrowLeft size={14} /> {t("form.back")}
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">{t("form.title")}</h1>
        <nav className="grid gap-3 sm:grid-cols-2" aria-label={t("form.aiMode")}>
          <Link href={href("local")} aria-current={!paid ? "page" : undefined} className={modeCard(!paid)}>
            <span className="block font-semibold">{t("form.localAI")}</span>
            <span className="mt-1 block text-sm text-muted">{t("form.localAIHint")}</span>
          </Link>
          <Link href={href("paid")} aria-current={paid ? "page" : undefined} className={modeCard(paid)}>
            <span className="block font-semibold">{t("form.paidAI")}</span>
            <span className="mt-1 block text-sm text-muted">{t("form.paidAIHint")}</span>
          </Link>
        </nav>
      </div>
      {!paid ? <ProductionWorkspace localCreation initialChannelName={initialSeries} /> : <>
        <div className="grid gap-1">
          <p className="text-sm text-muted">{t("form.paidWarning")} <Link className="text-accent underline" href="/production">{t("form.advancedProduction")}</Link></p>
          {!topic && !book && <h2 className="text-xl font-semibold">{t(footage ? "footage.title" : youtube ? "youtube.title" : "film.title")}</h2>}
          {!book && <p className="text-sm text-muted">{t(footage ? "footage.subtitle" : youtube ? "youtube.subtitle" : motion ? "film.subtitle" : "form.subtitle")}</p>}
          <nav className="mt-2 flex flex-wrap gap-2">
            <Link href={href("paid")} className={tab(topic)} aria-current={topic ? "page" : undefined}>{t("footage.tab.topic")}</Link>
            <Link href={href("paid", "book")} className={tab(book)} aria-current={book ? "page" : undefined}>{t("form.book")}</Link>
            <Link href={href("paid", "footage")} className={tab(footage)} aria-current={footage ? "page" : undefined}>{t("footage.tab.footage")}</Link>
            <Link href={href("paid", "youtube")} className={tab(youtube)} aria-current={youtube ? "page" : undefined}>{t("youtube.tab")}</Link>
            <Link href={href("paid", "motion")} className={tab(motion)} aria-current={motion ? "page" : undefined}>{t("film.tab")}</Link>
          </nav>
        </div>
        {book ? <ProductionWorkspace paidCreation initialChannelName={initialSeries} /> : footage ? <FootageForm /> : youtube ? <YoutubeForm /> : motion ? <MotionForm /> : paidTopic}
      </>}
    </div>
  );
}

async function paidTopicForm(initialSeries?: string) {
  const [list, library, samples] = await Promise.all([repo().summaries(), listLibraryCharacters(store()), loadStyleSamples(store())]);
  const series = summarizeSeries(list.episodes.filter((e) => e.input.topic !== "render demo"));
  const bank = library.filter((c) => c.pack && stylePackOf(c.pack));
  return <NewEpisodeForm series={series} initialSeries={initialSeries || undefined} bank={bank} samples={samples} />;
}
