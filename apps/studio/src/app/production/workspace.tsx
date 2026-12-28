"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { CINEMATIC_PHOTO, STYLE_PACKS } from "@ys/core/styles";
import type { ProductionRoute } from "@ys/core";

type Routes = Record<string, Record<string, ProductionRoute>>;
type Dashboard = {
  topicJob?: string;
  topicPlan?: { series: string; topics: { title: string }[] };
  channels: { id: string; name: string; budget: { episodeVnd: number; monthlyVnd?: number } }[];
  sources: { id: string; title: string; revision: string; kind: string }[];
  episodes: { id: string; title: string; waitingFor?: string; stages: Record<string, string> }[];
  queue: { episodeId: string; status: string; error?: string }[];
  spending: { id: string; stage: string; model: string; estimateVnd: number; actualVnd?: number; state: string }[];
  providers: { id: string; local: boolean; capabilities: string[] }[];
};
type Episode = {
  motionMode?: string;
  animationTargets?: Record<string, number>;
  animationSeconds?: Record<string, number>;
  script?: { id: string; narration: string }[];
  sceneEngines?: Record<string, string>;
  sceneRoutes: Record<string, Routes>;
  storyboardReady: boolean;
  storyboardApproved: boolean;
  stages: Record<string, string>;
  waitingFor?: string;
  failure?: string;
  renderId?: string;
  qc?: string;
  shorts: string[];
  deliveryApproved: boolean;
  analytics?: { metrics?: { views?: number; revenueVnd?: number; retentionPercent?: number; ctrPercent?: number }; actualVnd?: number; roi?: number };
};
const stages = ["research", "style", "story", "script", "cast", "concept", "voice", "shots", "keyframes", "clips", "timeline", "package", "short", "review"];
const capabilities = ["llm", "visual_qc", "tts", "tts_timestamps", "t2i", "i2i_multiref", "i2v"];
const files = ["video.mp4", "captions.srt", "thumbnail.jpg", "metadata.json", "credits.json", "costs.json", "manifest.json"];
const field = "field w-full";
const btn = "btn-ghost";

function Label({ children, name }: { children: ReactNode; name: string }) {
  return <label className="block text-sm"><span className="mb-0.5 block text-muted">{name}</span>{children}</label>;
}
function RouteFields({ models, localOnly = false }: { models: Dashboard["providers"]; localOnly?: boolean }) {
  return <div className="grid gap-2 sm:grid-cols-4">
    <Label name="Stage"><select className={field} name="stage">{stages.map((stage) => <option key={stage}>{stage}</option>)}</select></Label>
    <Label name="Capability"><select className={field} name="capability">{capabilities.map((capability) => <option key={capability}>{capability}</option>)}</select></Label>
    <Label name="Mode"><select className={field} name="mode"><option value="local">Local</option>{!localOnly && <option value="paid">Paid</option>}</select></Label>
    <Label name="Model ID"><input className={field} name="model" list="production-models" placeholder="Inherit" />
      <datalist id="production-models">{models.filter((m) => !localOnly || m.local).map((m) => <option key={m.id} value={m.id}>{m.local ? "Local" : "Paid"} · {m.capabilities.join(", ")}</option>)}
        <option value="ollama:qwen3:8b">Local · text</option><option value="ollama:qwen2.5vl:7b">Local · visual QC</option>
        <option value="vieneu:tts">Local · Vietnamese/English voice</option></datalist></Label>
  </div>;
}

function addRoute(data: FormData, routes: Routes): Routes {
  const model = String(data.get("model") ?? "").trim();
  if (!model) return routes;
  const stage = String(data.get("stage")), capability = String(data.get("capability"));
  const mode = data.get("mode") === "paid" ? "paid" : "local";
  return { ...routes, [stage]: { ...routes[stage], [capability]: { mode, model } } };
}
function RouteList({ routes }: { routes: Routes }) {
  return <ul className="space-y-1 text-sm">{Object.entries(routes).flatMap(([stage, caps]) =>
    Object.entries(caps).map(([capability, route]) => <li key={`${stage}-${capability}`}>{stage} · {capability} · {route.mode} · {route.model}</li>))}</ul>;
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Production request failed.");
  return body as T;
}

export default function ProductionWorkspace({ localCreation = false, paidCreation = false, initialChannel, initialChannelName }: {
  localCreation?: boolean; paidCreation?: boolean; initialChannel?: string; initialChannelName?: string;
}) {
  const router = useRouter();
  const [dashboard, setDashboard] = useState<Dashboard>();
  const [episode, setEpisode] = useState<Episode>();
  const [channel, setChannel] = useState(initialChannel ?? "");
  const [selected, setSelected] = useState("");
  const [scene, setScene] = useState("");
  const [checked, setChecked] = useState<string[]>([]);
  const [routes, setRoutes] = useState<Routes>({});
  const [channelRoutes, setChannelRoutes] = useState<Routes>({});
  const [sceneRoutes, setSceneRoutes] = useState<Routes>({});
  const [sourceKind, setSourceKind] = useState("text");
  const [paidMode, setPaidMode] = useState(paidCreation);
  const localDraft = localCreation || !paidMode;
  const [motionMode, setMotionMode] = useState("vector");
  const [stylePack, setStylePack] = useState("");
  const [topics, setTopics] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [filesReady, setFilesReady] = useState(false);
  const refresh = useCallback(async () => {
    const value = await request<Dashboard>(`/api/production?channel=${encodeURIComponent(channel)}${localCreation ? "&localOnly=1" : ""}`);
    setDashboard(value);
    if (selected) setEpisode(await request<Episode>(`/api/production?episode=${encodeURIComponent(selected)}`));
  }, [channel, selected, localCreation]);
  useEffect(() => {
    void refresh().catch((failure: Error) => setError(failure.message));
    const timer = setInterval(() => void refresh().catch(() => {}), 4000);
    return () => clearInterval(timer);
  }, [refresh]);

  async function action<T>(kind: string, body: FormData | Record<string, unknown>, message: string): Promise<T | undefined> {
    setBusy(true);
    setError("");
    try {
      const result = await request<T>(`/api/production?action=${kind}`, {
        method: "POST", ...(body instanceof FormData ? { body } : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
      });
      setStatus(message);
      await refresh();
      return result;
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const onForm = (handler: (data: FormData) => void) => (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    handler(new FormData(event.currentTarget));
  };
  const tools = dashboard?.providers ?? [];
  const money = (n: number) => `${n.toLocaleString("en-US")} VND`;
  const optional = (data: FormData, key: string) => data.get(key) ? Number(data.get(key)) : undefined;
  return <div className="space-y-7">
    {localCreation ? <p className="rounded-xl border border-line bg-panel p-4 text-sm">Local AI · Qwen (Ollama), VieNeu-TTS and local rendering. <span className="font-medium">0 VND in AI API charges.</span></p> : <header><h1 className="text-3xl font-semibold">Knowledge Content Factory</h1></header>}
    <div aria-live="polite">{error ? <p className="text-red-400" role="alert">{error}</p> : status && <p className="text-accent">{status}</p>}</div>
    <section className="space-y-3 rounded-xl border border-line bg-panel p-5">
      <h2 className="text-xl font-medium">Channels</h2>
      <Label name="Active channel"><select className={field} value={channel} onChange={(e) => { setChannel(e.target.value); setSelected(""); setEpisode(undefined); setChecked([]); setRoutes({}); }}>
        <option value="">Select a channel</option>{dashboard?.channels.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select></Label>
      <details open={localCreation && !dashboard?.channels.length}>
        <summary className="cursor-pointer text-accent">Create a channel</summary>
        <form className="mt-3 space-y-3" onSubmit={onForm((data) => {
          void action<{ id: string }>("channel", {
            name: data.get("name"), audience: data.get("audience"), language: data.get("language"), style: data.get("style"),
            voiceId: data.get("voice") || undefined, presenter: data.get("presenter") || undefined,
            animationTargets: { "2d": Number(data.get("part2d")), motion: Number(data.get("partMotion")), "3d": Number(data.get("part3d")), "ai-video": Number(data.get("partAi")) },
            minutes: Number(data.get("minutes")), shorts: Number(data.get("shorts")),
            budget: localCreation ? undefined : { episodeVnd: Number(data.get("episodeBudget")), monthlyVnd: optional(data, "monthly"), vndPerUsd: optional(data, "exchange") },
            stages: addRoute(data, channelRoutes),
          }, "Channel created.").then((result) => { if (result) setChannel(result.id); });
        })}>
          <div className="grid gap-3 sm:grid-cols-3">
            <Label name="Channel name"><input className={field} name="name" required maxLength={120} defaultValue={initialChannelName} /></Label>
            <Label name="Audience"><input className={field} name="audience" required maxLength={300} /></Label>
            <Label name="Narration language"><select className={field} name="language"><option value="vi">Vietnamese</option><option value="en">English</option></select></Label>
            <Label name="Style"><input className={field} name="style" maxLength={300} /></Label>
            <Label name="Character bank ID"><input className={field} name="presenter" /></Label>
            <Label name="Provider voice ID"><input className={field} name="voice" /></Label>
            <Label name="Episode minutes"><input className={field} type="number" name="minutes" min={8} max={15} defaultValue={10} /></Label>
            <Label name="Shorts per episode"><input className={field} type="number" name="shorts" min={3} max={5} defaultValue={3} /></Label>
            {!localCreation && <Label name="Episode budget in VND"><input className={field} type="number" name="episodeBudget" min={1} defaultValue={350000} /></Label>}
            <Label name="2D target %"><input className={field} type="number" name="part2d" min={0} max={100} defaultValue={60} /></Label>
            <Label name="Motion graphics target %"><input className={field} type="number" name="partMotion" min={0} max={100} defaultValue={localCreation ? 35 : 30} /></Label>
            <Label name="3D target %"><input className={field} type="number" name="part3d" min={0} max={100} defaultValue={5} /></Label>
            <Label name="AI video target %"><input className={field} type="number" name="partAi" min={0} max={100} defaultValue={localCreation ? 0 : 5} /></Label>
            {!localCreation && <>
              <Label name="Monthly budget in VND"><input className={field} type="number" name="monthly" min={1} /></Label>
              <Label name="VND per USD for reservations"><input className={field} type="number" name="exchange" min={1} step="any" /></Label>
            </>}
          </div>
          <h3 className="font-medium">Channel provider defaults</h3>
          <RouteFields models={tools} localOnly={localCreation} /><RouteList routes={channelRoutes} />
          <button type="button" className={btn} onClick={(event) => { if (event.currentTarget.form) setChannelRoutes(addRoute(new FormData(event.currentTarget.form), channelRoutes)); }}>Add route</button>
          <button className="btn-primary" disabled={busy}>Save channel</button>
        </form>
      </details>
    </section>
    {channel && <>
      <section className="space-y-3 rounded-xl border border-line bg-panel p-5">
        <h2 className="text-xl font-medium">Source library</h2>
        <form className="space-y-2" onSubmit={onForm((data) => { data.set("channel", channel); void action("source", data, "Source revision imported."); })}>
          <div className="grid gap-2 sm:grid-cols-3">
            <Label name="Title"><input className={field} name="title" required maxLength={240} /></Label>
            <Label name="Format"><select className={field} name="kind" value={sourceKind} onChange={(e) => setSourceKind(e.target.value)}>
              {["text", "markdown", "pdf", "epub", "url", "topic"].map((kind) => <option key={kind}>{kind}</option>)}
            </select></Label>
            <Label name="Rights or permission"><input className={field} name="rights" required maxLength={300} /></Label>
          </div>
          {sourceKind === "url" ? <Label name="Public HTTPS URL"><input className={field} name="url" type="url" required /></Label> :
            <><Label name="File"><input className={field} type="file" name="file" accept=".pdf,.epub,.txt,.md" /></Label>
              {["text", "markdown", "topic"].includes(sourceKind) && <Label name="Or paste text"><textarea className={field} name="text" rows={2} /></Label>}</>}
          <label className="block text-sm"><input name="approved" type="checkbox" required /> I have permission to use this source.</label>
          <button className="btn-primary" disabled={busy}>Import source</button>
        </form>
      </section>
      <section className="space-y-3 rounded-xl border border-line bg-panel p-5">
        <h2 className="text-xl font-medium">New production batch</h2>
        <button type="button" className={btn} disabled={busy || !dashboard?.sources.length}
          onClick={() => void action("topics", { channel }, "Local topic planning started.")}>Suggest a series from sources</button>
        {dashboard?.topicJob === "error" && <p className="text-red-400">Topic planning failed. Check that the configured Ollama model is installed and its local endpoint is reachable.</p>}
        {dashboard?.topicPlan && <div><p>{dashboard.topicPlan.series}</p><ul>
          {dashboard.topicPlan.topics.map((entry) => <li key={entry.title}><button type="button" className="text-accent underline"
            onClick={() => setTopics((current) => [current, entry.title].filter(Boolean).join("\n"))}>{entry.title}</button></li>)}
        </ul></div>}
        <form className="space-y-3" onSubmit={onForm((data) => {
          const topics = String(data.get("topics") ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
          const sources = data.getAll("source").map((entry) => { const [id, revision] = String(entry).split("/"); return { id, revision }; });
          void action<{ ids: string[] }>("episode", { channel, episodes: topics.map((topic) => ({ topic, sources, motionMode, stylePack: stylePack || undefined,
            render3d: data.get("world") === "on", overrides: { stages: addRoute(data, routes) },
            localOnly: localDraft, allowPaidDataSharing: !localDraft && data.get("sharing") === "on" })) }, "Episode drafts created.").then((result) => {
              if (localCreation && result?.ids.length) router.push(`/production?channel=${encodeURIComponent(channel)}`);
            });
        })}>
          <Label name="Topics, one per line"><textarea className={field} required name="topics" rows={3} value={topics} onChange={(event) => setTopics(event.target.value)} /></Label>
          {!!dashboard?.sources.length && <fieldset><legend>Evidence sources</legend>{dashboard.sources.map((source) =>
            <label className="block text-sm" key={`${source.id}/${source.revision}`}><input type="checkbox" name="source" value={`${source.id}/${source.revision}`} /> {source.title} · {source.kind} · {source.revision.slice(0, 8)}</label>)}</fieldset>}
          <div className="grid gap-3 sm:grid-cols-2">
            <Label name="Visual style"><select className={field} value={stylePack} onChange={(e) => {
              setStylePack(e.target.value);
              if (e.target.value === CINEMATIC_PHOTO) setMotionMode("still");
            }}>
              <option value="">Automatic (channel style)</option>
              {STYLE_PACKS.map((pack) => <option key={pack.id} value={pack.id}>{pack.id === CINEMATIC_PHOTO ? "Ảnh điện ảnh · Cinematic photography" : pack.name.en}</option>)}
            </select></Label>
            <Label name="Motion"><select className={field} value={motionMode} onChange={(e) => setMotionMode(e.target.value)}>
              <option value="vector" disabled={stylePack === CINEMATIC_PHOTO}>Vector animation</option>
              <option value="still">Still images with camera motion</option>
            </select></Label>
          </div>
          {motionMode === "still" && <p className="text-sm text-muted">Local image generation uses ComfyUI with the configured text-to-image and reference-image workflows.</p>}
          {!localCreation && <Label name="AI mode"><select className={field} value={paidMode ? "paid" : "local"} onChange={e => {
            setPaidMode(e.target.value === "paid"); setRoutes({});
          }}><option value="local">Local AI</option><option value="paid">Paid / mixed AI</option></select></Label>}
          <h3 className="font-medium">Episode provider overrides</h3>
          <RouteFields key={String(localDraft)} models={tools} localOnly={localDraft} /><RouteList routes={routes} />
          <button type="button" className={btn} onClick={(event) => { if (event.currentTarget.form) setRoutes(addRoute(new FormData(event.currentTarget.form), routes)); }}>Add route</button>
          {motionMode === "vector" && <label className="block text-sm"><input type="checkbox" name="world" /> Use 3D for planned scenes</label>}
          {!localDraft && <label className="block text-sm"><input type="checkbox" name="sharing" /> Approve sharing inputs with the paid providers selected for these episodes.</label>}
          <button className="btn-primary" disabled={busy}>Create drafts</button>
        </form>
      </section>
      {!localCreation && <section className="space-y-3 rounded-xl border border-line bg-panel p-5">
        <h2 className="text-xl font-medium">Production queue</h2>
        <div className="flex flex-wrap gap-3">{(["queue", "pause", "cancel"] as const).map((command) =>
          <button key={command} type="button" className={btn} disabled={busy || !checked.length}
            onClick={() => void action(command, { ids: checked }, "Queue updated.")}>{command === "queue" ? "Run or resume" : command === "pause" ? "Pause" : "Cancel"}</button>)}</div>
        <ul className="space-y-2">{dashboard?.episodes.map((item) => {
          const job = dashboard.queue.find(({ episodeId }) => episodeId === item.id);
          return <li key={item.id} className="flex flex-wrap items-center gap-3 border-t border-line py-2 text-sm">
            <input type="checkbox" aria-label={`Select ${item.title}`} checked={checked.includes(item.id)} onChange={(e) => setChecked(e.target.checked ? [...checked, item.id] : checked.filter((id) => id !== item.id))} />
            <button type="button" className="text-accent underline" onClick={() => { setSelected(item.id); setScene(""); setSceneRoutes({}); setFilesReady(false); }}>{item.title}</button>
            <span>{item.waitingFor ? `Approve ${item.waitingFor}` : job?.status ?? "draft"}</span>{job?.error && <span className="text-red-400">{job.error}</span>}
          </li>;
        })}</ul>
      </section>}
    </>}
    {!localCreation && episode && selected && <section className="space-y-4 rounded-xl border border-line bg-panel p-5">
      <h2 className="text-xl font-medium">Episode review</h2>
      <Link className="text-accent underline" href={`/episodes/${selected}`}>Open editor, references and preview</Link>
      {episode.storyboardReady && episode.animationTargets && <p className="text-sm text-muted">{
        Object.entries(episode.animationTargets).map(([engine, target]) => `${engine} ${target}% target · ${(episode.animationSeconds?.[engine] ?? 0).toFixed(1)} s planned`).join(" | ")
      }</p>}
      {episode.failure && <p className="text-red-400">{episode.failure}</p>}
      {episode.storyboardReady && !episode.storyboardApproved && <button className={btn} disabled={busy}
        onClick={() => void action("approve-storyboard", { episode: selected }, "Storyboard approved.")}>Approve current storyboard</button>}
      {!!episode.script?.length && <form className="space-y-2" onSubmit={onForm((data) => {
        void action("scene", { episode: selected, scene, engine: data.get("engine"), overrides: addRoute(data, sceneRoutes) }, "Scene queued for regeneration after storyboard approval.");
      })}>
        <h3 className="font-medium">Scene routing and animation</h3>
        <Label name="Scene"><select className={field} required value={scene} onChange={(e) => { setScene(e.target.value); setSceneRoutes(episode.sceneRoutes[e.target.value] ?? {}); }}>
          <option value="">Choose a scene</option>{episode.script.map((entry) => <option key={entry.id} value={entry.id}>{entry.id} · {entry.narration.slice(0, 75)}</option>)}</select></Label>
        {scene && <>
          {episode.motionMode !== "still" && <Label name="Animation engine"><select className={field} name="engine" key={scene} defaultValue={episode.sceneEngines?.[scene] ?? "2d"}>
            <option value="2d">2D rig</option><option value="motion">Motion graphics</option><option value="3d">3D</option><option value="ai-video">AI video</option>
          </select></Label>}
          <RouteFields models={tools} /><RouteList routes={sceneRoutes} />
          <button type="button" className={btn} onClick={(event) => { if (event.currentTarget.form) setSceneRoutes(addRoute(new FormData(event.currentTarget.form), sceneRoutes)); }}>Add route</button>
          <button type="button" className={btn} onClick={() => setSceneRoutes({})}>Clear overrides</button>
          <button className="btn-primary" disabled={busy}>Save scene settings</button>
        </>}
      </form>}
      <details><summary>Import music or sound effects</summary>
        <form className="mt-2 grid gap-2 sm:grid-cols-3" onSubmit={onForm((data) => {
          data.set("episode", selected);
          void action("audio", data, "Audio added. Preview and approve the new mix.");
        })}>
          <Label name="WAV or MP3"><input className={field} required type="file" name="file" accept=".wav,.mp3" /></Label>
          <Label name="Track role"><select className={field} name="role"><option value="music">Music</option><option value="sfx">Sound effect</option></select></Label>
          <Label name="Rights"><input className={field} name="rights" required /></Label>
          <Label name="Start time in seconds"><input className={field} type="number" name="startSec" min={0} defaultValue={0} step="any" /></Label>
          <Label name="Volume"><input className={field} type="number" name="volume" min={0} max={1} step={0.05} defaultValue={0.2} /></Label>
          <label className="self-end text-sm"><input name="approved" type="checkbox" required /> I have permission to include this audio.</label>
          <button className="btn-primary" disabled={busy}>Attach track</button>
        </form>
      </details>
      {episode.renderId && <>
        <p>Technical QC · {episode.qc ?? "pending"}</p>
        {!episode.deliveryApproved ? <button className={btn} disabled={busy || episode.qc !== "complete"} onClick={() => void action("approve-delivery", { episode: selected }, "Delivery approved.")}>Approve delivery</button> :
          <button className="btn-primary" disabled={busy} onClick={() => void action("export", { episode: selected }, "Delivery files ready.").then((result) => { if (result) setFilesReady(true); })}>Prepare delivery files</button>}
        {filesReady && <ul>{files.map((file) => <li key={file}><a className="text-accent underline" href={`/api/production?episode=${selected}&file=${file}`}>{file}</a></li>)}</ul>}
        <details><summary>Audience metrics</summary>
          <form className="mt-3 grid gap-2 sm:grid-cols-3" onSubmit={onForm((data) => {
            void action("metrics", { episode: selected, observedAt: data.get("observedAt"), views: optional(data, "views"),
              retentionPercent: optional(data, "retentionPercent"), ctrPercent: optional(data, "ctrPercent"), revenueVnd: optional(data, "revenueVnd") }, "Metrics recorded.");
          })}>
            <Label name="Observation date"><input className={field} required type="date" name="observedAt" /></Label>
            <Label name="Views"><input className={field} type="number" min={0} name="views" /></Label>
            <Label name="Retention %"><input className={field} type="number" min={0} max={100} step="any" name="retentionPercent" /></Label>
            <Label name="CTR %"><input className={field} type="number" min={0} max={100} step="any" name="ctrPercent" /></Label>
            <Label name="Revenue in VND"><input className={field} type="number" min={0} name="revenueVnd" /></Label>
            <button className="btn-primary self-end" disabled={busy}>Save metrics</button>
          </form>
          <p className="mt-2 text-sm">Views {episode.analytics?.metrics?.views ?? "unavailable"} · Cost {episode.analytics?.actualVnd === undefined ? "unavailable" : money(episode.analytics.actualVnd)} · ROI {episode.analytics?.roi === undefined ? "unavailable" : `${(episode.analytics.roi * 100).toFixed(1)}%`}</p>
        </details>
      </>}
      {!!episode.shorts.length && <div><h3 className="font-medium">Short drafts</h3><ul>{episode.shorts.map((id, i) =>
        <li key={id}><button type="button" className="text-accent underline" onClick={() => { setSelected(id); setScene(""); setFilesReady(false); }}>Review Short {i + 1}</button></li>)}</ul></div>}
    </section>}
    {!localCreation && channel && <section className="space-y-3 rounded-xl border border-line bg-panel p-5">
      <h2 className="text-xl font-medium">Budget and paid jobs</h2>
      {dashboard?.channels.filter(({ id }) => id === channel).map(({ id, budget }) =>
        <p className="text-sm" key={id}>Episode limit {money(budget.episodeVnd)} · Monthly limit {budget.monthlyVnd ? money(budget.monthlyVnd) : "unset"}</p>)}
      {dashboard && dashboard.spending.length === 0 && <p className="text-sm">Paid API spending · 0 VND</p>}
      <ul>{dashboard?.spending.map((job) => <li className="border-t border-line py-2 text-sm" key={job.id}>
        {job.stage} · {job.model} · {job.state} · {job.actualVnd === undefined ? `${money(job.estimateVnd)} reserved or estimated` : money(job.actualVnd)}
        {["uncertain", "in-flight", "estimated"].includes(job.state) && <form className="flex items-end gap-2" onSubmit={onForm((data) => {
          void action("reconcile", { channel, job: job.id, actualVnd: optional(data, "actual") }, "Paid job reconciled.");
        })}>
          <Label name="Billed VND"><input className={field} type="number" name="actual" required min={0} /></Label>
          <button className={btn} disabled={busy}>Record actual charge</button>
        </form>}
      </li>)}</ul>
    </section>}
  </div>;
}
