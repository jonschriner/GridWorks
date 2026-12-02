import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FORM_LIMITS, formDefaults, isFormInput, visibleFormElements, type FormInput, type FormReceipt, type FormSubmission, type FormValue, type FormValues, type PublicForm } from '@gridworks/shared';
import { api, ApiError } from '../api';
import { createAuthClient, type AuthClient } from '../auth';
import { loadRuntimeConfig, PRODUCT_NAME } from '../config';

const errMessage = (e: unknown) => e instanceof Error ? e.message : 'Something went wrong.';

export function FormPage({ token }: { token: string }) {
  const [form, setForm] = useState<PublicForm | null>(null);
  const [auth, setAuth] = useState<AuthClient | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    async function load() {
      try {
        let form: PublicForm;
        try { form = await api.publicForm(token); }
        catch (e) {
          if (!(e instanceof ApiError) || e.status !== 401) throw e;
          const client = await createAuthClient(await loadRuntimeConfig());
          if (live) setAuth(client);
          if (!client.currentEmail()) return;
          form = await api.publicForm(token, await client.headers());
        }
        if (live) setForm(form);
      } catch (e) { if (live) setError(errMessage(e)); }
    }
    void load();
    return () => { live = false; };
  }, [token]);
  return <div className="public-page"><main className="public-card intake-card">
    <div className="brand">▦ {PRODUCT_NAME}</div>
    {form ? <IntakeForm form={form} onSubmit={async (data) => api.submitForm(token, data, await auth?.headers())} />
      : auth?.providers.some((p) => p.kind === 'workforce') ? <>
        <h1>HDR staff sign-in</h1><p>Sign in with your HDR account to open this form.</p>
        {error && <p role="alert" className="error-note">{error}</p>}
        <button className="primary" onClick={() => void auth.login('workforce').catch((e) => setError(errMessage(e)))}>Sign in</button>
      </> : error ? <><h1>Link unavailable</h1><p role="alert" className="error-note">{error}</p></>
      : <p role="status">{auth ? 'HDR staff sign-in is unavailable.' : 'Loading…'}</p>}
  </main></div>;
}

export function IntakeForm({ form, onSubmit }: { form: PublicForm; onSubmit?: (data: FormSubmission) => Promise<FormReceipt> }) {
  const [values, setValues] = useState<FormValues>(() => formDefaults(form.definition));
  const [files, setFiles] = useState<Record<string, File[]>>({});
  const [website, setWebsite] = useState('');
  const [captcha, setCaptcha] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [formGeneration, setFormGeneration] = useState(0);
  const [copy, setCopy] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<FormReceipt | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const receiptRef = useRef<HTMLHeadingElement>(null);
  const visible = visibleFormElements(form.definition, values);
  useEffect(() => { if (error) errorRef.current?.focus(); }, [error]);
  useEffect(() => {
    if (!receipt) return;
    receiptRef.current?.focus();
    if (!receipt.redirectUrl || receipt.copy !== undefined) return;
    const next = receipt.redirectUrl;
    const timer = window.setTimeout(() => window.location.assign(next), 4000);
    return () => window.clearTimeout(timer);
  }, [receipt]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!onSubmit || busy) return;
    setBusy(true);
    setError('');
    try {
      const selected = Object.entries(files).filter(([id]) => visible.has(id));
      const uploads = selected.flatMap(([, files]) => files);
      if (uploads.length > FORM_LIMITS.files || uploads.some((f) => !f.size) || uploads.reduce((n, f) => n + f.size, 0) > FORM_LIMITS.fileBytes) {
        throw new Error('Attach up to five nonempty files, 2 MB combined.');
      }
      const data: FormSubmission = {
        values: Object.fromEntries(Object.entries(values).filter(([id]) => visible.has(id))),
        files: Object.fromEntries(await Promise.all(selected.map(async ([id, files]) => [id, await Promise.all(files.map(encodeFile))]))),
        website, copy, captchaResponse: captcha || undefined,
      };
      const saved = await onSubmit(data);
      if (saved.reloadAfterSubmit) {
        setValues(formDefaults(form.definition));
        setFiles({});
        setCopy(false);
        setWebsite('');
        setCaptcha('');
        setAttempt((n) => n + 1);
        setFormGeneration((n) => n + 1);
      }
      setReceipt(saved);
    } catch (e) {
      setError(errMessage(e));
      setCaptcha('');
      setAttempt((n) => n + 1);
    } finally { setBusy(false); }
  }
  if (receipt && !receipt.reloadAfterSubmit) return <section>
    <h1 tabIndex={-1} ref={receiptRef}>Response submitted</h1>
    <p className="intake-text">{receipt.confirmation}</p>
    {receipt.copy !== undefined && <button type="button" onClick={() => downloadCopy(receipt.copy ?? '')}>Download my response</button>}
    {receipt.redirectUrl && <p>{receipt.copy === undefined && 'Redirecting shortly. '}<a href={receipt.redirectUrl} rel="noreferrer">Continue now</a></p>}
  </section>;
  return <section>
    {receipt?.reloadAfterSubmit && <div>
      <h2 tabIndex={-1} ref={receiptRef}>Response submitted</h2>
      <p className="intake-text">{receipt.confirmation}</p>
      {receipt.copy !== undefined && <button type="button" onClick={() => downloadCopy(receipt.copy ?? '')}>Download my response</button>}
    </div>}
    <h1>{form.name}</h1>
    <p className="muted small">Required fields are marked with an asterisk (*).</p>
    <form key={formGeneration} onSubmit={submit} className="intake-form">
      {form.definition.elements.filter((field) => visible.has(field.id)).map((field) => {
        if (field.kind === 'divider') return <hr key={field.id} />;
        if (field.kind === 'heading' || field.kind === 'description') return <div key={field.id} className="intake-text">
          {field.kind === 'heading' ? <h2>{field.label}</h2> : <p>{field.label}</p>}{field.description && <p>{field.description}</p>}
        </div>;
        if (isFormInput(field) && field.choiceStyle) return <ChoiceGroup key={field.id} field={field} value={values[field.id]}
          setValue={(value) => setValues((prev) => ({ ...prev, [field.id]: value }))} />;
        const input = isFormInput(field) ? <IntakeInput field={field} value={values[field.id]} setValue={(value) => setValues((prev) => ({ ...prev, [field.id]: value }))} /> :
          field.kind === 'file' ? <input type="file" multiple required={!!field.required && !files[field.id]?.length}
            onChange={(e) => setFiles((prev) => ({ ...prev, [field.id]: Array.from(e.target.files ?? []) }))} /> : null;
        if (!input) return null;
        return <label key={field.id} className="field">
          <span>{field.label}{'required' in field && field.required ? ' *' : ''}</span>
          {field.description && <span className="muted small intake-text">{field.description}</span>}
          {input}
          {field.kind === 'file' && <span className="muted small">Up to 5 files, 2 MB total.{files[field.id]?.length ? ' Selected: ' + files[field.id].map((f) => f.name).join(', ') : ''}</span>}
        </label>;
      })}
      {onSubmit && <>
        <div hidden aria-hidden="true"><label>Website<input name="website" value={website} onChange={(e) => setWebsite(e.target.value)} tabIndex={-1} autoComplete="off" /></label></div>
        {form.settings.submitterCopy && <label className="form-check"><input type="checkbox" checked={copy} onChange={(e) => setCopy(e.target.checked)} /> Send me a copy of my responses{form.settings.access === 'public' ? ' (download)' : ' by email'}</label>}
        {form.settings.captcha && (form.captchaSiteKey ? <Captcha key={attempt} siteKey={form.captchaSiteKey} onToken={setCaptcha} /> : <p role="alert">CAPTCHA is not available.</p>)}
        {error && <p role="alert" tabIndex={-1} ref={errorRef} className="error-note">{error}</p>}
        <button className="primary" type="submit" disabled={busy || (form.settings.captcha && !captcha)}>{busy ? 'Submitting…' : 'Submit'}</button>
      </>}
    </form>
  </section>;
}

function ChoiceGroup({ field, value, setValue }: { field: FormInput; value?: FormValue; setValue(value: FormValue): void }) {
  const selected = Array.isArray(value) ? value : [];
  const radio = field.choiceStyle === 'radio';
  return <fieldset className="intake-choices">
    <legend>{field.label}{field.required ? ' *' : ''}</legend>
    {field.description && <p className="muted small intake-text">{field.description}</p>}
    {field.options?.map((option) => <label key={option} className="form-check">
      <input type={radio ? 'radio' : 'checkbox'} name={field.id} required={radio && !!field.required}
        checked={radio ? value === option : selected.includes(option)}
        onChange={(e) => setValue(radio ? option : e.target.checked ? [...selected, option] : selected.filter((item) => item !== option))} /> {option}
    </label>)}
  </fieldset>;
}

function IntakeInput({ field, value, setValue }: { field: FormInput; value?: FormValue; setValue(value: FormValue): void }) {
  const required = !!field.required;
  if (field.kind === 'checkbox') return <input type="checkbox" checked={value === true} required={required} onChange={(e) => setValue(e.target.checked)} />;
  if (field.kind === 'textarea') return <textarea value={String(value ?? '')} maxLength={FORM_LIMITS.text} required={required} rows={4} onChange={(e) => setValue(e.target.value)} />;
  if (field.kind === 'select') return <select value={String(value ?? '')} required={required} onChange={(e) => setValue(e.target.value)}>
    <option value="">Select an option</option>{field.options?.map((o) => <option key={o}>{o}</option>)}
  </select>;
  if (field.kind === 'multi-select') return <select multiple size={Math.min(6, Math.max(2, field.options?.length ?? 0))} value={Array.isArray(value) ? value : []}
    required={required} onChange={(e) => setValue(Array.from(e.target.selectedOptions, (o) => o.value))}>
    {field.options?.map((o) => <option key={o}>{o}</option>)}
  </select>;
  if (field.kind === 'multi-contact') return <MultiContact value={value} required={required} setValue={setValue} />;
  const numeric = field.kind === 'number' || field.kind === 'percent';
  return <input type={numeric ? 'number' : field.kind === 'contact' ? 'email' : field.kind === 'date' ? 'date' : 'text'}
    value={numeric && field.kind === 'percent' && typeof value === 'number' ? value * 100 : String(value ?? '')}
    placeholder={field.kind === 'percent' ? 'Percent (e.g. 25)' : undefined}
    step={numeric ? 'any' : undefined} required={required} maxLength={field.kind === 'contact' ? 254 : FORM_LIMITS.text}
    onChange={(e) => setValue(numeric && e.target.value ? e.target.valueAsNumber / (field.kind === 'percent' ? 100 : 1) : e.target.value)} />;
}

function MultiContact({ value, required, setValue }: { value?: FormValue; required: boolean; setValue(value: FormValue): void }) {
  const [text, setText] = useState(Array.isArray(value) ? value.join(', ') : '');
  return <input type="email" multiple required={required} value={text} placeholder="Separate email addresses with commas"
    onChange={(e) => { setText(e.target.value); setValue([...new Set(e.target.value.split(',').map((v) => v.trim()).filter(Boolean))]); }} />;
}

function encodeFile(file: File): Promise<{ name: string; data: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.onload = () => resolve({ name: file.name, data: String(reader.result).split(',')[1] });
    reader.readAsDataURL(file);
  });
}

function downloadCopy(text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'form-response.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface Turnstile {
  render(node: HTMLElement, options: { sitekey: string; callback(token: string): void; 'expired-callback'(): void; 'error-callback'(): void }): string;
  remove(id: string): void;
}
let captchaScript: Promise<Turnstile> | undefined;
function loadCaptcha() {
  if (!captchaScript) captchaScript = new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => {
      const turnstile = (window as Window & { turnstile?: Turnstile }).turnstile;
      if (turnstile) resolve(turnstile); else reject();
    };
    script.onerror = () => { script.remove(); reject(); };
    document.head.append(script);
  }).catch((e) => { captchaScript = undefined; throw e; });
  return captchaScript;
}

function Captcha({ siteKey, onToken }: { siteKey: string; onToken(token: string): void }) {
  const mount = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    let clean: (() => void) | undefined;
    void loadCaptcha().then((widget) => {
      if (!live || !mount.current) return;
      const id = widget.render(mount.current, { sitekey: siteKey, callback: onToken,
        'expired-callback': () => onToken(''), 'error-callback': () => { onToken(''); setError(true); } });
      clean = () => widget.remove(id);
    }).catch(() => { if (live) setError(true); });
    return () => { live = false; clean?.(); };
  }, [siteKey, onToken]);
  return <div>{error && <p role="alert">Could not load CAPTCHA. Reload the page and try again.</p>}<div ref={mount} /></div>;
}
