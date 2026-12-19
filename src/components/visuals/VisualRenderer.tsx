"use client";

import { useState } from "react";

import type { ArticleVisual } from "@/lib/ui/types";
import { asSafeString, asSafeStringArray, isSafeImageUrl } from "@/lib/ui/sanitize";

interface VisualRendererProps {
  visual: ArticleVisual;
  accent?: "cs" | "discovery";
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function ArchitectureVisual({ params }: { params: Record<string, unknown> }) {
  const title = asSafeString(params.title, "Architecture");
  const layers = asArray(params.layers).map((layer) => {
    const rec = asRecord(layer);
    return {
      name: asSafeString(rec.name, "Layer"),
      nodes: asSafeStringArray(rec.nodes),
    };
  });

  return (
    <div className="visual-body" data-template="architecture">
      <div className="visual-title">{title}</div>
      <div className="arch-stack">
        {layers.map((layer, idx) => (
          <div key={`${layer.name}-${idx}`} className="arch-layer">
            <div className="arch-layer-name">{layer.name}</div>
            <div className="arch-nodes">
              {layer.nodes.map((node, nIdx) => (
                <span key={`${node}-${nIdx}`} className="arch-node">
                  {node}
                </span>
              ))}
            </div>
            {idx < layers.length - 1 && (
              <div className="arch-arrow" aria-hidden="true">
                ↓
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function SequenceVisual({ params }: { params: Record<string, unknown> }) {
  const actors = asSafeStringArray(params.actors);
  const events = asArray(params.events).map((ev) => {
    const rec = asRecord(ev);
    return {
      actor: asSafeString(rec.actor, actors[0] ?? "Actor"),
      label: asSafeString(rec.label, ""),
    };
  });

  return (
    <div className="visual-body" data-template="sequence">
      {actors.length > 0 && (
        <div className="seq-actors" aria-label="Sequence actors">
          {actors.map((actor, idx) => (
            <span key={`${actor}-${idx}`} className="seq-actor-pill">
              {actor}
            </span>
          ))}
        </div>
      )}
      <ol className="seq-events">
        {events.map((ev, idx) => {
          const actorIdx = actors.indexOf(ev.actor);
          const isSecond = actorIdx === 1;
          return (
            <li
              key={`${ev.actor}-${idx}`}
              className={`seq-event ${isSecond ? "seq-event-alt" : ""}`}
            >
              <span className="seq-step-num">{idx + 1}</span>
              <span className="seq-event-actor">{ev.actor}</span>
              <span className="seq-event-label">{ev.label}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function MemoryLayoutVisual({ params }: { params: Record<string, unknown> }) {
  const title = asSafeString(params.title, "Memory layout");
  const regions = asArray(params.regions).map((reg) => {
    const rec = asRecord(reg);
    return {
      label: asSafeString(rec.label, "Segment"),
      range: asSafeString(rec.range, ""),
      detail: asSafeString(rec.detail, ""),
      accent: asSafeString(rec.accent, "neutral"),
    };
  });

  return (
    <div className="visual-body" data-template="memory_layout">
      <div className="visual-title">{title}</div>
      <div className="mem-stack">
        {regions.map((region, idx) => (
          <div key={`${region.label}-${idx}`} className={`mem-region mem-${region.accent}`}>
            <div className="mem-region-top">
              <strong className="mem-region-label">{region.label}</strong>
              {region.range && <code className="mem-range">{region.range}</code>}
            </div>
            {region.detail && <div className="mem-detail">{region.detail}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

function CacheLineVisual({ params }: { params: Record<string, unknown> }) {
  const caption = asSafeString(params.caption, "Cache line layout");
  const lineSize = asSafeString(params.lineSizeBytes, "64");
  const slots = asArray(params.slots).map((slot) => {
    const rec = asRecord(slot);
    return {
      offset: asSafeString(rec.offset, ""),
      label: asSafeString(rec.label, ""),
      state: asSafeString(rec.state, "shared"),
    };
  });

  return (
    <div className="visual-body" data-template="cache_line">
      <div className="visual-title">
        {caption} ({lineSize}B)
      </div>
      <div className="cache-grid">
        {slots.map((slot, idx) => (
          <div key={`${slot.offset}-${idx}`} className={`cache-slot cache-${slot.state}`}>
            <span className="cache-offset">Bytes {slot.offset}</span>
            <strong className="cache-label">{slot.label}</strong>
            <span className="cache-state">{slot.state}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function TimelineVisual({ params }: { params: Record<string, unknown> }) {
  const title = asSafeString(params.title, "Timeline");
  const events = asArray(params.events).map((ev) => {
    const rec = asRecord(ev);
    return {
      year: asSafeString(rec.year, ""),
      title: asSafeString(rec.title, ""),
      detail: asSafeString(rec.detail, ""),
    };
  });

  return (
    <div className="visual-body" data-template="timeline">
      <div className="visual-title">{title}</div>
      <ol className="timeline-list">
        {events.map((ev, idx) => (
          <li key={`${ev.year}-${idx}`} className="timeline-item">
            <span className="timeline-year">{ev.year}</span>
            <div className="timeline-content">
              <strong>{ev.title}</strong>
              {ev.detail && <p className="timeline-detail">{ev.detail}</p>}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

function StateMachineVisual({ params }: { params: Record<string, unknown> }) {
  const initial = asSafeString(params.initial, "");
  const states = asArray(params.states).map((st) => {
    const rec = asRecord(st);
    return {
      id: asSafeString(rec.id, ""),
      description: asSafeString(rec.description, ""),
    };
  });
  const transitions = asArray(params.transitions).map((tr) => {
    const rec = asRecord(tr);
    return {
      from: asSafeString(rec.from, ""),
      to: asSafeString(rec.to, ""),
      trigger: asSafeString(rec.trigger, ""),
    };
  });

  return (
    <div className="visual-body" data-template="state_machine">
      <div className="sm-states">
        {states.map((st, idx) => (
          <div
            key={`${st.id}-${idx}`}
            className={`sm-state ${st.id === initial ? "sm-state-initial" : ""}`}
          >
            <div className="sm-state-head">
              <strong>{st.id}</strong>
              {st.id === initial && <span className="sm-badge">Initial</span>}
            </div>
            {st.description && <div className="sm-desc">{st.description}</div>}
          </div>
        ))}
      </div>
      {transitions.length > 0 && (
        <ul className="sm-transitions">
          {transitions.map((tr, idx) => (
            <li key={`${tr.from}-${tr.to}-${idx}`} className="sm-transition">
              <span className="sm-edge">
                {tr.from} → {tr.to}
              </span>
              <span className="sm-trigger">{tr.trigger}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ChartVisual({ params }: { params: Record<string, unknown> }) {
  const title = asSafeString(params.title, "Chart");
  const unit = asSafeString(params.unit, "");
  const series = asArray(params.series).map((item) => {
    const rec = asRecord(item);
    const num = typeof rec.value === "number" && Number.isFinite(rec.value) ? rec.value : 0;
    return {
      label: asSafeString(rec.label, ""),
      value: num,
      accent: asSafeString(rec.accent, "cs"),
    };
  });

  const maxVal = Math.max(1, ...series.map((s) => s.value));

  return (
    <div className="visual-body" data-template="chart">
      <div className="visual-title">{title}</div>
      <div className="chart-bars">
        {series.map((bar, idx) => {
          const pct = Math.max(4, Math.round((bar.value / maxVal) * 100));
          return (
            <div key={`${bar.label}-${idx}`} className="chart-row">
              <div className="chart-row-meta">
                <span>{bar.label}</span>
                <strong>
                  {bar.value}
                  {unit ? ` ${unit}` : ""}
                </strong>
              </div>
              <div className="chart-track" aria-hidden="true">
                <div className={`chart-fill chart-${bar.accent}`} style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ComparisonVisual({ params }: { params: Record<string, unknown> }) {
  const columns = asSafeStringArray(params.columns);
  const rows = asArray(params.rows).map((row) => asSafeStringArray(row));

  return (
    <div className="visual-body" data-template="comparison">
      <div className="comp-table-wrap">
        <table className="comp-table">
          {columns.length > 0 && (
            <thead>
              <tr>
                {columns.map((col, idx) => (
                  <th key={`${col}-${idx}`} scope="col">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {rows.map((row, rIdx) => (
              <tr key={`row-${rIdx}`}>
                {row.map((cell, cIdx) =>
                  cIdx === 0 ? (
                    <th key={`cell-${rIdx}-${cIdx}`} scope="row">
                      {cell}
                    </th>
                  ) : (
                    <td key={`cell-${rIdx}-${cIdx}`}>{cell}</td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CodeVisual({ params }: { params: Record<string, unknown> }) {
  const language = asSafeString(params.language, "text");
  const caption = asSafeString(params.caption, "");
  const lines = asSafeStringArray(params.lines);
  const highlightSet = new Set(
    asArray(params.highlightLines).filter((n): n is number => typeof n === "number"),
  );

  return (
    <div className="visual-body" data-template="code">
      <div className="code-header">
        <span className="code-lang">{language}</span>
        {caption && <span className="code-caption">{caption}</span>}
      </div>
      <pre className="code-pre">
        <code>
          {lines.map((line, idx) => {
            const lineNum = idx + 1;
            const highlighted = highlightSet.has(lineNum);
            return (
              <span
                key={`line-${lineNum}`}
                className={`code-line ${highlighted ? "code-line-hi" : ""}`}
              >
                <span className="code-num" aria-hidden="true">
                  {lineNum}
                </span>
                <span className="code-text">{line}</span>
              </span>
            );
          })}
        </code>
      </pre>
    </div>
  );
}

function SimulationVisual({
  params,
  alt,
}: {
  params: Record<string, unknown>;
  alt: string;
}) {
  const title = asSafeString(params.title, "Interactive simulation");
  const steps = asArray(params.steps).map((step) => {
    const rec = asRecord(step);
    const metrics = asArray(rec.metrics).map((m) => {
      const mRec = asRecord(m);
      return {
        name: asSafeString(mRec.name, ""),
        value: asSafeString(mRec.value, ""),
      };
    });
    return {
      label: asSafeString(rec.label, "Step"),
      status: asSafeString(rec.status, "neutral"),
      summary: asSafeString(rec.summary, ""),
      metrics,
    };
  });

  const [stepIdx, setStepIdx] = useState(0);
  const [showTextEquivalent, setShowTextEquivalent] = useState(false);

  const fallbackStep = { label: "Initial state", status: "neutral", summary: alt, metrics: [] };
  const safeSteps = steps.length > 0 ? steps : [fallbackStep];
  const current = safeSteps[Math.min(stepIdx, safeSteps.length - 1)] ?? fallbackStep;

  return (
    <div className="visual-body" data-template="simulation">
      <div className="sim-header">
        <div className="visual-title">{title}</div>
        <span className="sim-step-badge">
          Step {stepIdx + 1} / {safeSteps.length}
        </span>
      </div>

      <div className="sim-stage" aria-live="polite">
        <div className={`sim-label sim-status-${current.status}`}>{current.label}</div>
        {current.metrics.length > 0 && (
          <dl className="sim-metrics">
            {current.metrics.map((metric, idx) => (
              <div key={`${metric.name}-${idx}`} className="sim-metric">
                <dt>{metric.name}</dt>
                <dd>{metric.value}</dd>
              </div>
            ))}
          </dl>
        )}
        <p className="sim-summary">{current.summary}</p>
      </div>

      <div className="sim-controls">
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
          disabled={stepIdx === 0}
        >
          Back
        </button>
        <button
          type="button"
          className="btn-primary"
          onClick={() => setStepIdx((i) => Math.min(safeSteps.length - 1, i + 1))}
          disabled={stepIdx >= safeSteps.length - 1}
        >
          Step forward
        </button>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setStepIdx(0)}
          disabled={stepIdx === 0}
        >
          Reset
        </button>
        <button
          type="button"
          className="btn-ghost"
          aria-expanded={showTextEquivalent}
          onClick={() => setShowTextEquivalent((v) => !v)}
        >
          {showTextEquivalent ? "Hide text equivalent" : "Text equivalent"}
        </button>
      </div>

      {showTextEquivalent && (
        <div className="sim-text-eq" role="region" aria-label="Simulation text equivalent">
          <p>{alt}</p>
          <ol>
            {safeSteps.map((s, i) => (
              <li key={`eq-${i}`}>
                <strong>{s.label}:</strong> {s.summary}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}

function LicensedImageVisual({
  params,
  alt,
}: {
  params: Record<string, unknown>;
  alt: string;
}) {
  const rawSrc = params.src;
  const caption = asSafeString(params.caption, "");
  const license = asSafeString(params.license, "");
  const safeSrc = isSafeImageUrl(rawSrc) ? rawSrc : null;

  return (
    <div className="visual-body" data-template="licensed_image">
      {safeSrc ? (
        <div className="licensed-img-box">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={safeSrc}
            alt={alt}
            loading="lazy"
            decoding="async"
            className="licensed-img"
            width={600}
            height={280}
          />
        </div>
      ) : (
        <div className="licensed-img-blocked" role="note">
          Image URL blocked by safety policy. Description: {alt}
        </div>
      )}
      {(caption || license) && (
        <div className="licensed-img-meta">
          {caption && <span>{caption}</span>}
          {license && <span className="licensed-img-license">{license}</span>}
        </div>
      )}
    </div>
  );
}

export function VisualRenderer({ visual, accent = "cs" }: VisualRendererProps) {
  const params = asRecord(visual.parameters);

  let content: React.ReactNode;
  switch (visual.template) {
    case "architecture":
      content = <ArchitectureVisual params={params} />;
      break;
    case "sequence":
      content = <SequenceVisual params={params} />;
      break;
    case "memory_layout":
      content = <MemoryLayoutVisual params={params} />;
      break;
    case "cache_line":
      content = <CacheLineVisual params={params} />;
      break;
    case "timeline":
      content = <TimelineVisual params={params} />;
      break;
    case "state_machine":
      content = <StateMachineVisual params={params} />;
      break;
    case "chart":
      content = <ChartVisual params={params} />;
      break;
    case "comparison":
      content = <ComparisonVisual params={params} />;
      break;
    case "code":
      content = <CodeVisual params={params} />;
      break;
    case "simulation":
      content = <SimulationVisual params={params} alt={visual.alt} />;
      break;
    case "licensed_image":
      content = <LicensedImageVisual params={params} alt={visual.alt} />;
      break;
    default:
      content = (
        <div className="visual-body" data-template="fallback">
          <p>{visual.alt}</p>
        </div>
      );
  }

  return (
    <figure
      className={`visual-frame visual-accent-${accent}`}
      aria-label={visual.alt}
    >
      {content}
      <figcaption className="sr-only">{visual.alt}</figcaption>
    </figure>
  );
}
