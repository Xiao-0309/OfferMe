/* Modified for OfferMe (2026); derived from MeetingCopilot. See UPSTREAM.md. */
import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import type { KbSlot, StoredSession } from '../../shared/protocol';
import { Icon } from './Icon';
import { useT } from '../i18n';
import { screenshotErrorMessage } from '../screenshotError';

export type TurnKind = 'segment' | 'continuous' | 'free' | 'translate' | 'vision';

export interface AnswerTurn {
  id: string;
  kind: TurnKind;
  label: string;
  text: string;
  status: 'streaming' | 'done' | 'error';
  error?: string;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Invalid image data'));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read image'));
    reader.readAsDataURL(file);
  });
}

/**
 * 智能体 conversation panel (R4) with a multi-session bar. Answers ACCUMULATE
 * as a scrolling session (never replaced); each meeting is its own session
 * with its own knowledge base. The 📷 full-display screenshot button only appears in
 * multimodal mode (it needs a vision model).
 */
export function AnswerSession({
  sessions,
  currentId,
  turns,
  resumeName,
  resumeChars,
  jdName,
  jdChars,
  notice,
  documentsPanel,
  visionReady,
  answersReady,
  answersHint,
  screenshotDisplay,
  onScreenshotDisplayChange,
  onSwitch,
  onNew,
  onDelete,
  onRename,
  onPickKb,
  onClearKb,
  onCancel,
  onClear,
  onFreeAsk,
  onShotAsk,
}: {
  documentsPanel?: ReactNode;
  sessions: StoredSession[];
  currentId: string;
  turns: AnswerTurn[];
  resumeName?: string;
  resumeChars: number;
  jdName?: string;
  jdChars: number;
  /** transient parse warning (e.g. scanned PDF with no text layer) */
  notice?: string | null;
  visionReady: boolean;
  /** false = no LLM configured; asking is disabled with an explanation */
  answersReady: boolean;
  answersHint: string;
  screenshotDisplay: string;
  onScreenshotDisplayChange: (value: string) => Promise<void>;
  onSwitch: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onPickKb: (slot: KbSlot) => void;
  onClearKb: (slot: KbSlot) => void;
  onCancel: (id: string) => void;
  onClear: () => void;
  onFreeAsk: (question: string) => void;
  onShotAsk: (question: string, imageDataUrl?: string) => void;
}) {
  const t = useT();
  const boxRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const activeSessionRef = useRef(currentId);
  activeSessionRef.current = currentId;
  const [image, setImage] = useState<{ name: string; dataUrl: string } | null>(null);
  const [imageError, setImageError] = useState('');
  const [screenshotBusy, setScreenshotBusy] = useState(false);
  const [displays, setDisplays] = useState<{ value: string; label: string; internal: boolean }[]>([]);
  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const currentName = sessions.find((s) => s.id === currentId)?.name ?? '';

  useEffect(() => {
    if (stick.current && boxRef.current) boxRef.current.scrollTop = turns.length ? boxRef.current.scrollHeight : 0;
  });

  useEffect(() => { setImage(null); setImageError(''); }, [currentId]);

  const refreshDisplays = () => {
    void window.offerme.screenshotDisplays().then(setDisplays).catch(() => setDisplays([]));
  };
  useEffect(() => { refreshDisplays(); }, []);

  const onScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  const submit = () => {
    const q = inputRef.current?.value.trim();
    if (!q && !image) return;
    if (image ? !visionReady : !answersReady) return;
    if (image) {
      onShotAsk(q || (t.uiLang === 'zh' ? '请描述这张图片，并回答其中的问题。' : 'Describe this image and answer any question in it.'), image.dataUrl);
      setImage(null);
    } else if (q) onFreeAsk(q);
    if (inputRef.current) inputRef.current.value = '';
  };

  const attachImage = async (file?: File) => {
    if (!file) return;
    const selectedSession = currentId;
    setImageError('');
    if (!SUPPORTED_IMAGE_TYPES.has(file.type) || file.size > MAX_IMAGE_BYTES) {
      setImageError(t.uiLang === 'zh' ? '请选择 10 MB 以内的 PNG、JPEG 或 WebP 图片。' : 'Choose a PNG, JPEG or WebP image under 10 MB.');
      return;
    }
    try {
      const dataUrl = await readImage(file);
      if (activeSessionRef.current === selectedSession) setImage({ name: file.name, dataUrl });
    } catch {
      if (activeSessionRef.current === selectedSession) setImageError(t.uiLang === 'zh' ? '图片读取失败，请重试。' : 'Could not read the image. Try again.');
    }
  };

  return (
    <section className="pane pane-answer">
      <header className="pane-head session-bar">
        <div className="section-heading"><span className="section-icon"><Icon name="spark"/></span><div><h2>{t.uiLang === 'zh' ? 'AI 问答' : 'AI answers'}</h2><span>{t.uiLang === 'zh' ? '结合对话与本场资料' : 'Grounded in your conversation & documents'}</span></div></div>
        <div className="pane-head-actions">
          <button className="icon-button" title={t.answer.renameTitle} aria-label={t.answer.renameTitle} onClick={() => { setNameDraft(currentName); setEditing(!editing); }}><Icon name="edit" size={16}/></button>
          <button className="icon-button" title={t.answer.deleteTitle} aria-label={t.answer.deleteTitle} onClick={() => onDelete(currentId)}><Icon name="trash" size={16}/></button>
          <button className="btn btn-sm btn-quiet" onClick={onClear} title={t.answer.clearTitle}>{t.answer.clear}</button>
        </div>
      </header>
      {editing && <form className="session-rename" onSubmit={(event) => { event.preventDefault(); onRename(currentId, nameDraft); setEditing(false); }}><input autoFocus value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} aria-label={t.answer.renameTitle} onKeyDown={(event) => { if(event.key === 'Escape') setEditing(false); }}/><button type="submit" className="btn btn-sm">{t.uiLang === 'zh' ? '保存名称' : 'Save name'}</button></form>}
      <div className="material-strip"><span>{t.uiLang === 'zh' ? '回答背景' : 'CONTEXT'}</span>        <button
          className={resumeChars > 0 ? 'btn btn-sm btn-on' : 'btn btn-sm'}
          onClick={() => onPickKb('resume')}
          title={
            resumeChars > 0
              ? t.answer.resumeSetTitle(resumeName ?? '', resumeChars)
              : t.answer.resumeEmptyTitle
          }
        >
          <Icon name="file" size={14}/>{t.answer.resume}{resumeChars > 0 && <Icon name="check" size={12}/>}
        </button>
        {resumeChars > 0 && (
          <button className="btn btn-sm" onClick={() => onClearKb('resume')} title={t.answer.resumeRemoveTitle}>
            ×
          </button>
        )}
        <button
          className={jdChars > 0 ? 'btn btn-sm btn-on' : 'btn btn-sm'}
          onClick={() => onPickKb('jd')}
          title={jdChars > 0 ? t.answer.jdSetTitle(jdName ?? '', jdChars) : t.answer.jdEmptyTitle}
        >
          <Icon name="file" size={14}/>{t.answer.jd}{jdChars > 0 && <Icon name="check" size={12}/>}
        </button>
        {jdChars > 0 && (
          <button className="btn btn-sm" onClick={() => onClearKb('jd')} title={t.answer.jdRemoveTitle}>
            ×
          </button>
        )}
</div>
      {documentsPanel}
      {notice && <div className="kb-notice">{notice}</div>}
      <div className="session" ref={boxRef} onScroll={onScroll}>
        {turns.length === 0 ? (
          <div className="pane-empty answer-empty">
            <span className="empty-symbol"><Icon name="spark" size={30}/></span>
            <h3>{t.uiLang === 'zh' ? '把信息，变成清晰的回答' : 'Turn context into clear answers'}</h3>
            <p>{t.uiLang === 'zh' ? '选择一段转录，或直接输入问题。添加项目与论文，让回答更贴近你的背景。' : 'Choose a transcript passage or ask a question. Add project documents and papers for more relevant answers.'}</p>
            <div className="prompt-suggestions">{(t.uiLang === 'zh' ? ['总结当前会话的关键内容', '提炼已添加论文的创新点', '梳理项目方案与技术难点'] : ['Summarize this conversation', 'Explain the papers’ contributions', 'Outline the project’s technical challenges']).map(question => <button key={question} disabled={!answersReady} onClick={() => { if (inputRef.current) { inputRef.current.value = question; inputRef.current.focus(); } }}><span>{question}</span><Icon name="arrow" size={15}/></button>)}</div>
          </div>
        ) : (
          turns.map((turn) => (
            <div key={turn.id} className={`turn turn-${turn.kind}`}>
              <div className="turn-head">
                <span className="turn-tag">{t.answer.kindTag[turn.kind]}</span>
                <span className="turn-label" title={turn.label}>
                  {turn.label}
                </span>
                {turn.status === 'streaming' ? (
                  <button className="btn btn-sm" onClick={() => onCancel(turn.id)}>
                    {t.answer.stop}
                  </button>
                ) : (
                  <button
                    className="btn btn-sm"
                    onClick={() => void navigator.clipboard.writeText(turn.text)}
                    title={t.answer.copyTitle}
                  >
                    <Icon name="copy" size={14}/>{t.answer.copy}
                  </button>
                )}
              </div>
              <div className="turn-body">
                {turn.status === 'error' ? (
                  <span className="answer-error">{turn.error}</span>
                ) : (
                  <>
                    {turn.text || (turn.kind === 'vision' ? t.answer.visionWaiting : t.answer.genWaiting)}
                    {turn.status === 'streaming' && <span className="cursor">▍</span>}
                  </>
                )}
              </div>
            </div>
          ))
        )}
      </div>
      {!answersReady && <div className="kb-notice">{answersHint}</div>}
      {image && <div className="answer-attachment"><Icon name="file" size={15}/><span title={image.name}>{image.name}</span><button type="button" className="icon-button" onClick={() => setImage(null)} aria-label={t.uiLang === 'zh' ? '移除图片' : 'Remove image'}><Icon name="close" size={14}/></button></div>}
      {imageError && <div className="answer-attachment-error" role="alert">{imageError}</div>}
      {screenshotBusy && <div className="answer-capture-status">{t.uiLang === 'zh' ? '正在截取所选屏幕…' : 'Capturing the selected display…'}</div>}
      {visionReady && displays.length > 1 && (
        <label className="answer-capture-target">
          <span>{t.uiLang === 'zh' ? '截图屏幕' : 'Capture display'}</span>
          <select
            value={displays.some((display) => display.value === screenshotDisplay) ? screenshotDisplay : displays.find((display) => display.internal)?.value ?? displays[0].value}
            onFocus={refreshDisplays}
            onChange={(event) => void onScreenshotDisplayChange(event.target.value)}
            title={t.uiLang === 'zh' ? '相机按钮和截图快捷键都使用此屏幕' : 'Camera button and screenshot hotkey both use this display'}
          >
            {displays.map((display) => <option key={display.value} value={display.value}>{display.internal ? (t.uiLang === 'zh' ? 'MacBook 内建屏幕' : 'Built-in display') : display.label}</option>)}
          </select>
        </label>
      )}
      <div className="answer-input">
        <input
          ref={inputRef}
          disabled={!answersReady && !visionReady}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit();
          }}
          placeholder={answersReady || visionReady ? t.answer.freePlaceholder : answersHint}
        />
        <button
          className="btn btn-primary"
          aria-label={t.uiLang === 'zh' ? '发送问题' : 'Send question'}
          disabled={!answersReady && !(visionReady && image)}
          title={answersReady ? undefined : answersHint}
          onClick={submit}
        >
          <Icon name="send" size={17}/><span>{t.uiLang === 'zh' ? '发送' : 'Send'}</span>
        </button>
        {visionReady && (
          <>
          <input ref={imageInputRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(event) => { void attachImage(event.target.files?.[0]); event.target.value = ''; }}/>
          <button className="btn" type="button" title={t.uiLang === 'zh' ? '上传图片提问（PNG/JPEG/WebP，最多 10 MB）' : 'Upload an image to ask about (PNG/JPEG/WebP, up to 10 MB)'} aria-label={t.uiLang === 'zh' ? '上传图片' : 'Upload image'} onClick={() => imageInputRef.current?.click()}><Icon name="file"/></button>
          <button
            className="btn"
            disabled={screenshotBusy}
            title={t.answer.shotTitle}
            onClick={async () => {
              setScreenshotBusy(true);
              try {
                setImageError('');
                const q = inputRef.current?.value.trim() ?? '';
                const img = await window.offerme.captureScreen();
                if (!img) throw new Error('SCREEN_CAPTURE_FAILED');
                if (inputRef.current) inputRef.current.value = '';
                setImage(null);
                onShotAsk(q, img);
              } catch (error) {
                setImageError(screenshotErrorMessage(error, t.uiLang === 'zh'));
              } finally {
                setScreenshotBusy(false);
              }
            }}
          >
            <Icon name="camera"/>
          </button>
          </>
        )}
      </div>
    </section>
  );
}
