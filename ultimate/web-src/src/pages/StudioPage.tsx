import { useCallback, useEffect, useRef, useState } from 'react';
import type { LibraryItem, Model, StudioJob, StudioOptions } from '../types';
import type { Handoff } from '../App';
import { api } from '../api';
import { useLive } from '../live';
import { LibraryPicker } from '../components/LibraryPicker';
import { DropZone } from '../components/DropZone';
import { CtaButton } from '../components/CtaButton';
import { Dock, Step } from '../components/Sheet';
import { Icon } from '../components/Icon';
import { MissingFolder } from '../components/MissingFolder';

type Mode = 'text' | 'image' | 'reference';

const BATCH_MAX = 200; // mirrors studio.MAX_BATCH — a folder of pictures to recreate at once

const RATIO_LABEL: Record<string, string> = {
  '9:16': '9:16 (Reels, TikTok, Shorts)',
  '3:4': '3:4 (Instagram portrait)',
  '1:1': '1:1 (square)',
  '4:3': '4:3',
  '16:9': '16:9 (YouTube)',
  '21:9': '21:9 (cinema)',
  adaptive: 'Like the input',
};

const STATUS_LABEL: Record<string, string> = {
  starting: 'Getting ready',
  PENDING: 'Waiting',
  RUNNING: 'Making it',
  downloading: 'Saving',
  saved: 'Saved',
  failed: 'Failed',
};

const money = (n: number) => `$${n.toFixed(2)}`;

function fileName(path: string) {
  return path.split('/').pop() || path;
}

function Picked({ model, paths, onRemove }: { model: Model; paths: string[]; onRemove: (p: string) => void }) {
  if (paths.length === 0) return null;
  return (
    <div className="picked">
      {paths.map((p) => (
        <span key={p} className="picked-item" title={p}>
          <img src={api.libraryThumb(model.id, p)} alt="" />
          <span className="small">{fileName(p)}</span>
          <button type="button" className="ref-remove" aria-label={`Remove ${fileName(p)}`} onClick={() => onRemove(p)}>
            <Icon name="x" size={12} />
          </button>
        </span>
      ))}
    </div>
  );
}

// AI Studio for one model: make videos (Wan / Seedance) or images (Seedream) with the model's own
// provider key. The price is shown automatically from the provider's published rates.
export function StudioPage({
  model,
  handoff,
  toast,
  onPost,
  onSettings,
  onLibrary,
  canManage = false,
}: {
  model: Model;
  handoff: Handoff | null;
  toast: (m: string) => void;
  onPost: (path: string) => void;
  onSettings: () => void;
  onLibrary: () => void;
  canManage?: boolean;
}) {
  const [options, setOptions] = useState<StudioOptions | null>(null);
  const [provider, setProvider] = useState('');
  const [jobs, setJobs] = useState<StudioJob[] | null>(null);
  const [mode, setMode] = useState<Mode>('reference');
  const [prompt, setPrompt] = useState('');
  const [videos, setVideos] = useState<string[]>([]);
  const [photos, setPhotos] = useState<string[]>([]);
  const [genModel, setGenModel] = useState('');
  const [resolution, setResolution] = useState('');
  const [ratio, setRatio] = useState('9:16');
  const [duration, setDuration] = useState(5);
  const [autoLength, setAutoLength] = useState(true);
  const [audio, setAudio] = useState(true);
  const [price, setPrice] = useState<number | null>(null);
  const [picking, setPicking] = useState<null | 'videos' | 'photos'>(null);
  // Which saved generations have their full prompt expanded — collapsed to one line by default so the
  // list stays short (a long prompt no longer blows up every card).
  const [openPrompts, setOpenPrompts] = useState<Set<string>>(() => new Set());
  const togglePrompt = (id: string) =>
    setOpenPrompts((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setJobs(await api.studioJobs(model.id));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [model.id]);

  // Load options for one provider (the model's default-connected one, or the one you switch to) and
  // set sensible defaults for it. Switching provider just refetches — your saved keys do the rest.
  const loadOptions = useCallback(
    (providerId?: string) => {
      api
        .modelStudioOptions(model.id, providerId)
        .then((o) => {
          setOptions(o);
          setProvider(o.provider);
          const modes = o.modes.map((x) => x.id);
          setMode(modes.includes('reference') ? 'reference' : (modes[0] as Mode));
          setGenModel(o.models[0]?.id ?? '');
          // Default to a mid quality (720p for video, 2K for images), not the priciest top tier — a
          // 1080p clip can cost ~2× a 720p one, so top quality is a deliberate choice, not the default.
          setResolution(o.resolutions[1] ?? o.resolutions[0]);
          setRatio(o.ratios[0] ?? '9:16');
          setDuration(o.durations.default || 5);
          setAutoLength(o.durations.auto);
          setVideos([]); // the reference slot is a video for Wan but a picture for image providers
        })
        .catch(() => {});
    },
    [model.id]
  );

  useEffect(() => {
    loadOptions();
    load();
  }, [loadOptions, load]);

  const kind = options?.kind ?? 'video';
  const connected = options?.connected ?? false;
  const needsWorkspace = options?.needsWorkspace ?? false;
  const providerName = options?.providerName ?? 'a provider';
  const isImage = kind === 'image';
  const faceSwap = options?.provider === 'facefusion';  // local face swap: no prompt, length or quality to pick
  // "From a photo" takes several reference pictures where the model reads them all — every image model,
  // and ArgoLink video (reference-to-video). A plain video first frame stays a single picture.
  const multiRef = isImage || options?.provider === 'argolink-video';
  const connectedProviders = (options?.providers ?? []).filter((p) => p.connected);

  // Sent here from Reel Finder or the library.
  const handled = useRef(0);
  useEffect(() => {
    if (!handoff || handoff.at === handled.current || !options) return;
    handled.current = handoff.at;
    const modes = options.modes.map((x) => x.id);
    if (handoff.kind === 'studio-prompt') {
      // From Prompt Making: drop the generated prompt in and switch to "From a photo" (image-to-video),
      // which is what carries this model's identity — the prompt only recreates the action and scene.
      if (handoff.prompt) setPrompt(handoff.prompt);
      setMode(modes.includes('image') ? 'image' : (modes[0] as Mode));
    } else if (handoff.kind === 'studio-video' && options.kind !== 'image' && modes.includes('reference')) {
      setMode('reference');
      setAutoLength(options.durations.auto);
      setVideos((v) => (v.includes(handoff.path) ? v : [...v, handoff.path].slice(-5)));
    } else if (handoff.kind !== 'studio-video' && modes.includes('image')) {
      setMode('image');
      setPhotos((p) => (p.includes(handoff.path) ? p : [...p, handoff.path].slice(-10)));
    }
  }, [handoff, options]);

  useLive((event) => {
    if (event.type !== 'studio_job' || event.model !== model.id) return;
    const job = event.data as StudioJob;
    setJobs((list) => {
      const rest = (list ?? []).filter((j) => j.id !== job.id);
      return [job, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    });
    if (job.status === 'saved') toast(`AI Studio saved ${job.kind === 'image' ? 'an image' : 'a video'} for ${model.name}`);
  });

  const maxVideos = options?.maxVideos ?? 5;
  const maxPhotos = options?.maxPhotos ?? 10;
  const modes = options?.modes ?? [{ id: 'text', name: 'From a prompt' }];

  // Recreating a folder: one output per reference picture, so the price (and the count) scale with it.
  const batchCount = isImage && mode === 'reference' ? Math.max(1, videos.length) : 1;

  // The automatic price, from the provider's rates, for the current settings (× the batch count).
  const estSeconds = isImage ? 0 : autoLength ? options?.estimateSeconds ?? 5 : duration;
  useEffect(() => {
    if (!connected || !genModel || !resolution) {
      setPrice(null);
      return;
    }
    let live = true;
    api
      .studioPrice(model.id, genModel, resolution, estSeconds, batchCount, provider)
      .then((r) => live && setPrice(r.price))
      .catch(() => live && setPrice(null));
    return () => {
      live = false;
    };
  }, [connected, genModel, resolution, estSeconds, batchCount, model.id, provider]);

  // Files chosen in any way (dragged in, a folder, or picked from the library) all land here.
  const addVideos = (paths: string[]) =>
    setVideos((v) => [...v, ...paths.filter((p) => !v.includes(p))].slice(-(isImage ? BATCH_MAX : maxVideos)));
  const addPhotos = (paths: string[]) =>
    setPhotos((p) =>
      mode === 'image' && !multiRef
        ? paths.slice(-1)
        : [...p, ...paths.filter((x) => !p.includes(x))].slice(-maxPhotos)
    );

  function choose(next: Mode) {
    setMode(next);
    if (options) setAutoLength(next === 'reference' && options.durations.auto);
  }

  // "Edit" on a saved output: drop it straight back into the reference slot and switch to recreate
  // mode, so a picture (or video) you just made can be refined without hunting for it in the library.
  function reuse(file: string) {
    choose('reference');
    addVideos([file]);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function pick(item: LibraryItem) {
    if (picking === 'videos') {
      // Image providers: the "reference" slot holds the picture(s) to recreate (kept separate from
      // the model photos). Video providers: reference videos.
      if (isImage) {
        if (item.kind !== 'image') return toast('Pick an image here.');
        addVideos([item.path]);
      } else {
        if (item.kind !== 'video') return toast('Pick a video here.');
        addVideos([item.path]);
      }
    } else {
      if (item.kind !== 'image') return toast('Pick a photo here.');
      addPhotos([item.path]);
    }
    setPicking(null);
  }

  async function generate() {
    setBusy(true);
    setError(null);
    try {
      const job = await api.createStudioJob(model.id, {
        provider,
        mode,
        prompt,
        model: genModel,
        resolution,
        ratio,
        duration: isImage ? null : autoLength ? -1 : duration,
        audio,
        photos: mode === 'text' ? [] : mode === 'image' && !multiRef ? photos.slice(0, 1) : photos,
        videos: mode === 'reference' ? videos : [],
      });
      setJobs((list) => [job, ...(list ?? []).filter((j) => j.id !== job.id)]);
      toast(
        isImage
          ? batchCount > 1
            ? `Recreating ${batchCount} pictures…`
            : 'Making the image…'
          : 'Sent — it usually takes a few minutes.'
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const ready =
    connected &&
    !busy &&
    (mode === 'text' ? prompt.trim().length > 0 : mode === 'image' ? photos.length > 0 : videos.length > 0);

  const verb = isImage ? 'image' : 'video';
  const showReference = modes.some((x) => x.id === 'reference');

  const maxSeconds = options?.durations.max ?? 30;
  const hasLength = !isImage && (options?.durations.max ?? 0) > 0;
  const sourcesDone = mode === 'image' ? photos.length > 0 : videos.length > 0;
  const modelName = (options?.models ?? []).find((m) => m.id === genModel)?.name ?? genModel;
  const outputSummary = [
    modelName,
    (options?.ratios?.length ?? 0) > 1 ? (ratio === 'adaptive' ? 'input shape' : ratio) : null,
    (options?.resolutions?.length ?? 0) > 1 ? resolution : null,
    hasLength ? (autoLength ? 'auto length' : `${duration} s`) : null,
    hasLength ? (audio ? 'with sound' : 'silent') : null,
  ]
    .filter(Boolean)
    .join(', ');

  const blocker = !connected
    ? `Connect ${model.name}'s provider first`
    : mode === 'reference' && videos.length === 0
      ? isImage
        ? 'Add a picture to recreate'
        : 'Add a reference video'
      : mode === 'image' && photos.length === 0
        ? `Add a photo of ${model.name}`
        : mode === 'text' && !prompt.trim()
          ? `Describe the ${verb}`
          : null;
  const batch = isImage && mode === 'reference' && batchCount > 1;

  let step = 0;
  return (
    <div>
      <header className="page-head">
        <h1>AI Studio</h1>
        <div className="page-actions">
          {connectedProviders.length > 1 ? (
            <div className="segmented" role="radiogroup" aria-label="Provider">
              {connectedProviders.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={provider === p.id}
                  className={provider === p.id ? 'on' : ''}
                  onClick={() => loadOptions(p.id)}
                >
                  {p.name}
                  {p.kind === 'image' ? ' (images)' : ''}
                </button>
              ))}
            </div>
          ) : (
            <span className={`status ${connected ? 'ok' : 'off'}`}>
              {providerName} {connected ? 'connected' : 'not connected'}
            </span>
          )}
        </div>
      </header>
      <MissingFolder model={model} kind="generated" onSettings={onSettings} />

      {picking && (
        <LibraryPicker
          model={model}
          kinds={
            picking === 'videos'
              ? isImage
                ? ['references', 'found', 'generated', 'photos']
                : ['found', 'references', 'generated']
              : ['photos', 'references', 'generated']
          }
          title={picking === 'videos' ? (isImage ? 'Pick a picture to recreate' : 'Pick a reference video') : `Pick a photo of ${model.name}`}
          videosOnly={picking === 'videos' && !isImage}
          imagesOnly={picking === 'photos' || (picking === 'videos' && isImage)}
          onPick={pick}
          onClose={() => setPicking(null)}
        />
      )}

      <div className="workspace">
        <section className="card sheet">
          {!connected && (
            <div className="callout">
              <div>
                <strong>{needsWorkspace ? 'Add your workspace ID' : 'Connect a video or image provider'}</strong>
                <p className="muted small">
                  {needsWorkspace
                    ? `${model.name}'s Wan key is saved. Wan also needs your Model Studio workspace ID.`
                    : `${model.name} needs a provider key before anything can be made.`}
                </p>
              </div>
              <button className="btn primary" onClick={onSettings}>
                {needsWorkspace ? 'Add the workspace ID' : `Set ${model.name}'s key`}
              </button>
            </div>
          )}

          {modes.length > 1 && (
            <Step n={++step} title="Start from" done>
              <div className="segmented wide" role="radiogroup" aria-label="What to start from">
                {modes.map((m) => (
                  <button key={m.id} type="button" role="radio" aria-checked={mode === m.id} className={mode === m.id ? 'on' : ''} onClick={() => choose(m.id)}>
                    {m.name}
                  </button>
                ))}
              </div>
            </Step>
          )}

          {mode !== 'text' && (
            <Step n={++step} title={mode === 'image' ? `Add ${multiRef ? 'photos' : 'a photo'} of ${model.name}` : isImage ? 'Add the pictures' : 'Add the reference and photos'} done={sourcesDone}>
              <div className={`sources${mode === 'reference' && showReference ? ' two' : ''}`}>
                {mode === 'reference' && showReference && (
                  <div className="source">
                    <span className="source-label">
                      {isImage ? `Picture${videos.length === 1 ? '' : 's'} to recreate` : `Reference video${videos.length > 1 ? 's' : ''}`}
                      {videos.length > 1 && <span className="count">{videos.length}</span>}
                    </span>
                    <DropZone
                      model={model}
                      accept={isImage ? 'image' : 'video'}
                      multiple
                      compact={videos.length > 0}
                      label={isImage ? 'Drop pictures or a folder' : 'Drop a reference video'}
                      hint="or click to choose"
                      onAdd={addVideos}
                      onBrowse={() => setPicking('videos')}
                    />
                    <Picked model={model} paths={videos} onRemove={(p) => setVideos((v) => v.filter((x) => x !== p))} />
                  </div>
                )}
                <div className="source">
                  <span className="source-label">
                    {faceSwap
                      ? `${model.name}'s face`
                      : mode === 'reference' || multiRef
                        ? `Photos of ${model.name}`
                        : isImage
                          ? `Photo of ${model.name} to start from`
                          : `Photo of ${model.name}, the first frame`}
                    {photos.length > 1 && <span className="count">{photos.length}</span>}
                    {(mode === 'reference' || multiRef) && !faceSwap && <span className="source-limit">up to {maxPhotos}</span>}
                  </span>
                  <DropZone
                    model={model}
                    accept="image"
                    multiple={mode !== 'image' || multiRef}
                    compact={photos.length > 0}
                    label={mode === 'image' && !multiRef ? 'Drop a photo' : `Drop ${model.name}'s photos or a folder`}
                    hint="or click to choose"
                    onAdd={addPhotos}
                    onBrowse={() => setPicking('photos')}
                  />
                  <Picked model={model} paths={photos} onRemove={(p) => setPhotos((v) => v.filter((x) => x !== p))} />
                </div>
              </div>
            </Step>
          )}

          {!faceSwap && (
            <Step
              n={++step}
              title={mode === 'text' ? `Describe the ${verb}` : 'Direct it'}
              done={prompt.trim().length > 0}
              aside={mode === 'text' ? undefined : <span className="optional">Optional</span>}
            >
              <textarea
                rows={3}
                value={prompt}
                aria-label={mode === 'text' ? `Describe the ${verb}` : 'Anything to add'}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={
                  mode === 'text'
                    ? isImage
                      ? `${model.name} on a city rooftop at golden hour, portrait, natural light`
                      : `${model.name} walking through a neon-lit street at night, slow motion, vertical`
                    : 'Keep the same look, outdoor golden hour light'
                }
              />
            </Step>
          )}

          <Step n={++step} title="Output" done last collapsible summary={outputSummary}>
            <div className="row2">
              <label className="field">
                <span>{options?.provider === 'wan' ? 'Wan version' : 'Model'}</span>
                <select value={genModel} onChange={(e) => setGenModel(e.target.value)}>
                  {(options?.models ?? []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
              {(options?.ratios?.length ?? 0) > 1 && (
                <label className="field">
                  <span>Shape</span>
                  <select value={ratio} onChange={(e) => setRatio(e.target.value)}>
                    {(options?.ratios ?? ['9:16']).map((r) => (
                      <option key={r} value={r}>
                        {RATIO_LABEL[r] ?? r}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {(options?.resolutions?.length ?? 0) > 1 && (
                <label className="field">
                  <span>Quality</span>
                  <select value={resolution} onChange={(e) => setResolution(e.target.value)}>
                    {(options?.resolutions ?? []).map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {hasLength && (
                <div className="field">
                  <span>
                    Length
                    <span className="field-value">{autoLength ? (mode === 'reference' ? 'like the reference' : 'auto') : `${duration} s`}</span>
                  </span>
                  <div className="length-row">
                    {options?.durations.auto && (
                      <label className="check">
                        <input type="checkbox" checked={autoLength} onChange={(e) => setAutoLength(e.target.checked)} />
                        <span>Auto</span>
                      </label>
                    )}
                    {!autoLength && (
                      <input
                        type="range"
                        min={options?.durations.min ?? 2}
                        max={maxSeconds}
                        value={duration}
                        aria-label="Length in seconds"
                        onChange={(e) => setDuration(+e.target.value)}
                      />
                    )}
                  </div>
                </div>
              )}
            </div>
            {hasLength && (
              <label className="check">
                <input type="checkbox" checked={audio} onChange={(e) => setAudio(e.target.checked)} />
                <span>With sound</span>
              </label>
            )}
          </Step>

          {error && <div className="notice error">{error}</div>}

          <Dock
            info={
              connected &&
              (price != null ? (
                <>
                  <span className="dock-figure">{money(price)}</span>
                  <span className="dock-note">
                    {isImage
                      ? batchCount > 1
                        ? `${batchCount} pictures, ${money(price / batchCount)} each`
                        : 'per image'
                      : autoLength
                        ? `about ${estSeconds} s, up to ${money((price / Math.max(estSeconds, 1)) * maxSeconds)} if it runs ${maxSeconds} s`
                        : `${duration} s at ${resolution}`}
                    {provider === 'argolink-video' && mode === 'reference' && <span className="dock-warn">Recreating bills about 2× your clip's length</span>}
                  </span>
                </>
              ) : (
                <span className="dock-note">The price shows once a model is set</span>
              ))
            }
          >
            <CtaButton
              icon="sparkles"
              label={busy ? 'Sending…' : blocker ?? (batch ? `Recreate ${batchCount} pictures` : `Make the ${verb}`)}
              win={batch ? `${batchCount} new looks, coming up` : `Bring ${model.name} to life`}
              busy={busy}
              disabled={!ready}
              onClick={generate}
            />
          </Dock>
        </section>

        <section className="card results">
          <div className="card-head">
            <h2>
              {model.name}'s {isImage ? 'images' : 'videos'}
            </h2>
            <button type="button" className="btn small" onClick={onLibrary}>
              <Icon name="folder" size={14} />
              Library
            </button>
          </div>
          {jobs === null ? (
            <p className="muted">Loading…</p>
          ) : jobs.length === 0 ? (
            <div className="empty">Nothing made yet. What you make lands here.</div>
          ) : (
            <div className="jobs">
              {jobs.map((job) => {
                const working = job.status !== 'saved' && job.status !== 'failed';
                const title =
                  job.kind === 'image'
                    ? job.mode === 'reference'
                      ? (job.total ?? 1) > 1
                        ? `Recreated ${job.done ?? job.total} of ${job.total} pictures`
                        : 'Recreated picture'
                      : job.mode === 'image'
                        ? 'From a photo'
                        : 'Image'
                    : job.mode === 'text'
                      ? 'From a prompt'
                      : job.mode === 'image'
                        ? 'From a photo'
                        : 'Like a reference';
                const facts = [
                  job.kind === 'image' ? null : job.seconds ? `${job.seconds} s` : job.duration === -1 ? 'auto length' : `${job.duration} s`,
                  job.ratio,
                  job.resolution,
                ].filter(Boolean);
                return (
                  <div key={job.id} className="job">
                    {job.file ? (
                      <img src={api.libraryThumb(model.id, job.file)} alt="" className="studio-thumb" />
                    ) : (
                      <span className={`studio-thumb empty${working ? ' working' : ''}`} />
                    )}
                    <div className="job-main">
                      <div className="job-head">
                        <span className="job-title">{title}</span>
                        <span className={`chip ${job.status === 'saved' ? 'published' : job.status === 'failed' ? 'failed' : 'posting'}`}>
                          {working && <span className="spinner" aria-hidden="true" />}
                          {STATUS_LABEL[job.status] ?? job.status}
                        </span>
                      </div>
                      <div className="facts">
                        {facts.map((f) => (
                          <span key={f}>{f}</span>
                        ))}
                        {job.cost != null && <span className="fact-cost">{money(job.cost)}</span>}
                      </div>
                      {job.prompt ? (
                        <button
                          type="button"
                          className={`studio-prompt${openPrompts.has(job.id) ? ' open' : ''}`}
                          onClick={() => togglePrompt(job.id)}
                          title={openPrompts.has(job.id) ? 'Hide the prompt' : 'Show the full prompt'}
                        >
                          <span className="studio-prompt-text">{job.prompt}</span>
                          <Icon name="chevron" size={12} className={`twist${openPrompts.has(job.id) ? ' open' : ''}`} />
                        </button>
                      ) : (
                        <div className="job-source">
                          {job.videos[0] ? fileName(job.videos[0]) : job.photos[0] ? fileName(job.photos[0]) : ''}
                        </div>
                      )}
                      {working && job.step && <div className="muted small">{job.step}…</div>}
                      {job.status === 'saved' && (job.failedCount ?? 0) > 0 && (
                        <div className="muted small">{job.failedCount} couldn’t be recreated</div>
                      )}
                      {job.error && <div className="batch-error">{job.error}</div>}
                      {job.file && (
                        <div className="job-actions">
                          <button className="btn primary small" onClick={() => onPost(job.file!)}>
                            Post
                          </button>
                          {showReference && (job.kind === 'image') === isImage && (
                            <button className="btn small" onClick={() => reuse(job.file!)}>
                              Edit
                            </button>
                          )}
                          {canManage && (
                            <button className="btn small" onClick={() => api.openFolder(job.file!).catch((e) => toast(e.message))}>
                              Show
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
