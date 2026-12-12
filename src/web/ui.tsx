import { fitsJsonDepth } from "../contracts/json.js";
import {
  useId,
  useState,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { helpPosition } from "./help-position.js";

export function tabIndexForKey(key: string, index: number, count: number) {
  if (!count) return undefined;
  if (key === "ArrowRight") return (index + 1) % count;
  if (key === "ArrowLeft") return (index + count - 1) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return undefined;
}

export function Tabs<T extends string>({
  label,
  value,
  onChange,
  items,
  children,
  panelClassName,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  items: ReadonlyArray<{ value: T; label: ReactNode }>;
  children: ReactNode;
  panelClassName?: string;
}) {
  const id = useId();
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = items.findIndex((item) => item.value === value);
  useLayoutEffect(() => {
    if (buttons.current.some((button) => button === document.activeElement))
      buttons.current[selectedIndex]?.focus();
  }, [selectedIndex]);
  return (
    <>
      <div className="tabs" role="tablist" aria-label={label}>
        {items.map((item, index) => (
          <button
            type="button"
            key={item.value}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            id={`${id}-tab-${index}`}
            role="tab"
            aria-selected={item.value === value}
            aria-controls={`${id}-panel`}
            tabIndex={item.value === value ? 0 : -1}
            onClick={() => onChange(item.value)}
            onKeyDown={(event) => {
              if (
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey
              )
                return;
              const next = tabIndexForKey(event.key, index, items.length);
              const target = next === undefined ? undefined : items[next];
              if (target && next !== undefined) {
                event.preventDefault();
                onChange(target.value);
              }
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-tab-${selectedIndex}`}
        tabIndex={0}
        className={panelClassName}
      >
        {children}
      </div>
    </>
  );
}

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, ReactNode> = {
    bank: (
      <>
        <path d="M4 4h7v16H4zM14 4h6v16h-6zM7 8h1M17 8h1" />
      </>
    ),
    run: (
      <>
        <path d="m9 5 11 7-11 7zM4 5v14" />
      </>
    ),
    results: (
      <>
        <path d="M4 4v16h17M8 16v-5m5 5V7m5 9V4" />
      </>
    ),
    settings: (
      <>
        <path d="M5 3v18M12 3v18M19 3v18M2 8h6m1 8h6m1-10h6" />
      </>
    ),
    arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
    plus: <path d="M12 5v14M5 12h14" />,
    check: <path d="m5 12 4 4 10-10" />,
    download: <path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5" />,
    agent: (
      <>
        <rect x="4" y="7" width="16" height="13" rx="4" />
        <path d="M12 3v4M8 13h.01M16 13h.01M9 17h6" />
      </>
    ),
    tool: (
      <>
        <path d="m14 6 4 4M3 21l9-9M14 3a6 6 0 0 0-5 8l4 4a6 6 0 0 0 8-5l-4 1-4-4z" />
      </>
    ),
    shield: (
      <>
        <path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6zM8 12l3 3 5-6" />
      </>
    ),
    close: <path d="m6 6 12 12M6 18 18 6" />,
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name] ?? paths.run}
    </svg>
  );
}

export function listenForHelpEscape(trigger: HTMLElement, hide: () => void) {
  const { ownerDocument } = trigger;
  const dialog = trigger.closest("dialog");
  // Hover leaves focus in the editor. A nested dialog owns its own Escape.
  const dismiss = (event: KeyboardEvent) => {
    if (
      event.key === "Escape" &&
      ownerDocument.activeElement?.closest("dialog") === dialog
    ) {
      event.preventDefault();
      event.stopPropagation();
      hide();
    }
  };
  const options = { capture: true };
  ownerDocument.addEventListener("keydown", dismiss, options);
  return () => ownerDocument.removeEventListener("keydown", dismiss, options);
}

export function Help({
  label,
  children,
  tooltip,
}: {
  label: string;
  children: ReactNode;
  tooltip?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState({ left: 12, top: 12 });
  const id = useId();
  useLayoutEffect(() => {
    if (!visible || open || !anchor.current) return;
    const stopListening = listenForHelpEscape(anchor.current, () =>
      setVisible(false),
    );
    const place = () => {
      if (!anchor.current || !popup.current) return;
      setPosition(
        helpPosition(
          anchor.current.getBoundingClientRect(),
          popup.current.getBoundingClientRect(),
          { width: window.innerWidth, height: window.innerHeight },
        ),
      );
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      stopListening();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [visible, open]);
  const showing = visible && !open;
  return (
    <span
      className="help"
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
    >
      <button
        ref={anchor}
        type="button"
        aria-haspopup="dialog"
        aria-describedby={id}
        aria-label={`About ${label}`}
        onFocus={() => setVisible(true)}
        onBlur={() => setVisible(false)}
        onClick={() => {
          setVisible(false);
          setOpen(true);
        }}
      >
        ?
      </button>
      {!showing && (
        <span id={id} className="sr-only" role="tooltip">
          {tooltip ?? children}
        </span>
      )}
      {showing &&
        createPortal(
          <span
            ref={popup}
            id={id}
            className="help-popover"
            role="tooltip"
            style={position}
          >
            {tooltip ?? children}
          </span>,
          anchor.current?.closest("dialog") ?? document.body,
        )}
      {open && (
        <Modal title={label} onClose={() => setOpen(false)}>
          <div className="help-body">{children}</div>
          <button className="button primary" onClick={() => setOpen(false)}>
            Got it
          </button>
        </Modal>
      )}
    </span>
  );
}

export function SectionIntro({
  title,
  description,
  details,
}: {
  title: string;
  description: string;
  details?: string;
}) {
  return (
    <div className="section-intro">
      <p>{description}</p>
      <Help label={title} tooltip={description}>
        <p>{description}</p>
        {details && <p>{details}</p>}
      </Help>
    </div>
  );
}

export function Field({
  label,
  help,
  children,
  required,
}: {
  label: string;
  help?: string;
  children: ReactNode;
  required?: boolean;
}) {
  return (
    <div className="field">
      <div className="field-label">
        {label}
        {required && <span className="required">Required</span>}
        {help && <Help label={label}>{help}</Help>}
      </div>
      {children}
    </div>
  );
}

export function Metric({
  label,
  value,
  detail,
}: {
  label: string;
  value: string | number | null | undefined;
  detail?: string;
}) {
  return (
    <div className="metric">
      <span>{label}</span>
      <strong className={value == null ? "metric-unknown" : ""}>
        {value ?? "Not recorded"}
      </strong>
      {detail && <small>{detail}</small>}
    </div>
  );
}

export function Status({ value }: { value: string }) {
  return (
    <span className={`status status-${value}`}>
      <i />
      {title(value)}
    </span>
  );
}

export function title(value: string) {
  return value
    .replaceAll("_", " ")
    .replace(/^./, (letter) => letter.toUpperCase());
}
export function number(value: number | null | undefined) {
  return value == null ? "Not recorded" : Intl.NumberFormat().format(value);
}
export function duration(value: number | null | undefined) {
  return value == null
    ? "Not recorded"
    : value < 1000
      ? `${Math.round(value)} ms`
      : `${(value / 1000).toFixed(1)} s`;
}
export function date(value: string | undefined) {
  return value
    ? new Date(value).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "Not recorded";
}
export function json(value: unknown) {
  // Two spaces per level on every line can exceed the browser string
  // limit. Bound both dimensions before allocating indented output.
  const compact = JSON.stringify(value);
  if (!compact || compact.length > 65536 || !fitsJsonDepth(value, 16))
    return compact;
  return JSON.stringify(value, null, 2);
}

export const controlHelp: Record<string, string> = {
  pause: "Finish the active question, then stop admitting new work.",
  halt: "Interrupt active work and preserve unfinished questions for Resume.",
  resume:
    "Continue unfinished questions with new attempts. Completed results stay saved.",
  cancel: "Interrupt work and end this run after cleanup finishes.",
};

export function ControlButtons({
  actions,
  onAction,
  pending,
}: {
  actions: readonly string[];
  onAction: (action: string) => void;
  pending?: string | null;
}) {
  return (
    <div className="actions">
      {actions.map((action) => (
        <button
          key={action}
          className={`button ${action === "resume" ? "primary" : action === "cancel" ? "danger" : "secondary"}`}
          title={controlHelp[action]}
          disabled={!!pending}
          onClick={() => onAction(action)}
        >
          {title(action)}
          {pending === action ? " requested..." : ""}
        </button>
      ))}
    </div>
  );
}

export function Empty({
  title: heading,
  children,
  action,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty-symbol">
        <Icon name="run" size={26} />
      </div>
      <h2>{heading}</h2>
      <p>{children}</p>
      {action}
    </div>
  );
}

export function ErrorNotice({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <div role="alert" className="notice error">
      {error instanceof Error ? error.message : String(error)}
    </div>
  );
}

export function PageHeading({
  title: heading,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <header className="page-heading">
      <div>
        <h1>{heading}</h1>
        {description && <p>{description}</p>}
      </div>
      {children && <div className="actions">{children}</div>}
    </header>
  );
}

export function Modal({
  title: heading,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const content = (
    <dialog
      ref={ref}
      className="modal-backdrop"
      aria-labelledby={id}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        event.stopPropagation();
        // Native dialogs make the background inert but can tab out to browser chrome.
        const stops = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            "button, input, select, textarea, a[href], summary, [tabindex]",
          ),
        ).filter(
          (item) =>
            item.tabIndex >= 0 &&
            !item.matches(":disabled") &&
            item.checkVisibility({ visibilityProperty: true }),
        );
        const first = stops[0];
        const last = stops.at(-1);
        if (document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }}
    >
      <section className="modal">
        <header>
          <h2 id={id}>{heading}</h2>
          <button
            className="icon-button"
            aria-label="Close dialog"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        {children}
      </section>
    </dialog>
  );
  return typeof document === "undefined"
    ? content
    : createPortal(content, document.body);
}

export function JsonView({ value }: { value: unknown }) {
  return <pre className="json-view">{json(value)}</pre>;
}
export function DownloadButton({
  filename,
  value,
  children = "Export JSON",
}: {
  filename: string;
  value: unknown;
  children?: ReactNode;
}) {
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([json(value)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <button className="button secondary" onClick={download}>
      <Icon name="download" size={15} />
      {children}
    </button>
  );
}
