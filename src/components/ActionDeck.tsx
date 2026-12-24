/* ------------------------------------------------------------------
   ActionDeck — dynamically matched action cards from the registry.
   Clicking a card selects and expands it inline to expose tactile
   sliders, segmented pills, toggle switches, mono inputs, and the
   primary Forge Amber execute button.
   ------------------------------------------------------------------ */

import { useEffect, useMemo, useState } from 'react';
import type {
  ActionDefinition,
  ActionOption,
  ActionSection,
  DetectedFile,
} from '../core/types';
import { registry } from '../core/registry';
import { Icon } from './icons';

interface ActionDeckProps {
  files: DetectedFile[];
  selected: ActionDefinition | null;
  onSelect: (action: ActionDefinition | null) => void;
  config: Record<string, unknown>;
  onConfigChange: (key: string, value: unknown) => void;
  onRun: () => void;
  processing: boolean;
  progressMessage?: string | null;
}

interface SliderSpec {
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
}

/** Derive sensible tactile slider bounds & readout formatting from option schema */
function getSliderSpec(opt: ActionOption): SliderSpec {
  const key = opt.key.toLowerCase();
  const label = opt.label.toLowerCase();

  if (key.includes('kb') || label.includes('(kb)')) {
    return {
      min: 10,
      max: 2000,
      step: 10,
      format: (v) => `< ${v} KB`,
    };
  }
  if (key.includes('opacity') || label.includes('opacity')) {
    return {
      min: 5,
      max: 50,
      step: 1,
      format: (v) => `${v}%`,
    };
  }
  if (key.includes('strength') || label.includes('strength')) {
    return {
      min: 5,
      max: 80,
      step: 1,
      format: (v) => `${v}%`,
    };
  }
  if (key.includes('quality') || label.includes('quality')) {
    return {
      min: 10,
      max: 100,
      step: 1,
      format: (v) => `${v}%`,
    };
  }
  if (key.includes('width') || key.includes('height') || label.includes('(px)')) {
    return {
      min: 128,
      max: 4096,
      step: 64,
      format: (v) => `${v} px`,
    };
  }
  return {
    min: 0,
    max: Math.max(100, Number(opt.default ?? 100) * 2),
    step: 1,
    format: (v) => String(v),
  };
}

/** Build a crisp action-specific execute button label */
function getExecuteLabel(action: ActionDefinition, files: DetectedFile[]): string {
  if (action.id === 'pdf-to-images') return 'PDF to Images';
  if (action.id === 'images-to-pdf') return 'Images to PDF';

  const count = files.length;
  const categories = new Set(files.map((f) => f.category));
  const nounMap: Record<string, [string, string]> = {
    image: ['Image', 'Images'],
    pdf: ['PDF', 'PDFs'],
    csv: ['CSV', 'CSVs'],
    json: ['JSON', 'JSON Files'],
    text: ['File', 'Files'],
    unknown: ['File', 'Files'],
  };
  const [singular, plural] =
    categories.size === 1
      ? (nounMap[[...categories][0] ?? 'unknown'] ?? ['File', 'Files'])
      : ['File', 'Files'];
  const countLabel = `${count} ${count === 1 ? singular : plural}`;

  const overrideMap: Record<string, string> = {
    'image.resize': `Resize ${countLabel}`,
    'textData.cleanText': `Clean ${countLabel}`,
    'textData.csvJson': `Convert ${countLabel}`,
    'textData.json': `Process ${countLabel}`,
    'image-remove-watermark': `Remove Watermark (${countLabel})`,
    'pdf-remove-watermark': `Remove Watermark (${countLabel})`,
    'pdf-clean-meta': `Strip Metadata (${countLabel})`,
  };
  if (overrideMap[action.id]) return overrideMap[action.id];

  const firstWord = action.label.split(/\s+/)[0] ?? 'Run';
  return `${firstWord} ${countLabel}`;
}

interface SegmentedControlProps {
  options: Array<{ label: string; value: string | number }>;
  selectedValue: string;
  onChange: (value: string | number) => void;
}

function SegmentedControl({
  options,
  selectedValue,
  onChange,
}: SegmentedControlProps) {
  return (
    <div className="inline-flex flex-wrap gap-1 p-1 rounded-lg bg-[#09090B] border border-white/[0.08]">
      {options.map((opt) => {
        const active = String(opt.value) === selectedValue;
        return (
          <button
            key={String(opt.value)}
            type="button"
            onClick={() => onChange(opt.value)}
            aria-pressed={active}
            className={`min-h-[38px] sm:min-h-0 px-3 py-1.5 rounded-md font-mono text-[11px] font-medium transition-all cursor-pointer ${
              active
                ? 'bg-amber-500 text-zinc-950 font-semibold shadow-[0_1px_2px_rgba(0,0,0,0.4)]'
                : 'text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.04]'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

interface ToggleSwitchProps {
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}

function ToggleSwitch({ label, checked, onChange }: ToggleSwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="w-full flex items-center justify-between gap-3 py-1 text-left group/toggle cursor-pointer"
    >
      <span className="text-xs font-medium text-zinc-300 group-hover/toggle:text-zinc-100 transition-colors">
        {label}
      </span>
      <span
        className={`relative shrink-0 w-9 h-5 rounded-full border transition-all duration-150 ${
          checked
            ? 'bg-amber-500/20 border-amber-500/60'
            : 'bg-[#09090B] border-white/[0.12] group-hover/toggle:border-white/[0.22]'
        }`}
      >
        <span
          className={`absolute top-0.5 w-3.5 h-3.5 rounded-full transition-all duration-150 ${
            checked
              ? 'left-[18px] bg-amber-400 shadow-[0_0_6px_rgba(245,158,11,0.45)]'
              : 'left-0.5 bg-zinc-500'
          }`}
        />
      </span>
    </button>
  );
}

interface RangeControlProps {
  opt: ActionOption;
  value: number;
  onChange: (next: number) => void;
}

function RangeControl({ opt, value, onChange }: RangeControlProps) {
  const spec = getSliderSpec(opt);
  const clamped = Math.min(spec.max, Math.max(spec.min, value));
  const pct = ((clamped - spec.min) / Math.max(1, spec.max - spec.min)) * 100;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-zinc-300">{opt.label}</span>
        <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-amber-500/10 border border-amber-500/25 font-mono text-[11px] font-medium text-amber-400 tabular-nums">
          {spec.format(value)}
        </span>
      </div>
      <div className="flex items-center gap-3">
        <input
          type="range"
          min={spec.min}
          max={spec.max}
          step={spec.step}
          value={clamped}
          onChange={(e) => onChange(Number(e.target.value))}
          className="bench-slider"
          style={{
            background: `linear-gradient(to right, #F59E0B ${pct}%, rgba(255,255,255,0.10) ${pct}%)`,
          }}
        />
      </div>
    </div>
  );
}

export function ActionDeck({
  files,
  selected,
  onSelect,
  config,
  onConfigChange,
  onRun,
  processing,
  progressMessage,
}: ActionDeckProps) {
  const actions = useMemo(() => registry.getMatchingActions(files), [files]);

  const coreActions = useMemo(
    () => actions.filter((a) => (a.section ?? 'core') === 'core'),
    [actions],
  );
  const pdfToolActions = useMemo(
    () => actions.filter((a) => a.section === 'pdf-tools'),
    [actions],
  );
  const hasBothSections = coreActions.length > 0 && pdfToolActions.length > 0;

  const [activeSection, setActiveSection] = useState<ActionSection>('core');

  // Keep activeSection aligned when selection or available actions change
  useEffect(() => {
    if (selected) {
      setActiveSection(selected.section ?? 'core');
    } else if (coreActions.length === 0 && pdfToolActions.length > 0) {
      setActiveSection('pdf-tools');
    } else if (pdfToolActions.length === 0 && coreActions.length > 0) {
      setActiveSection('core');
    }
  }, [selected, coreActions.length, pdfToolActions.length]);

  const visibleActions = hasBothSections
    ? activeSection === 'pdf-tools'
      ? pdfToolActions
      : coreActions
    : actions;

  if (actions.length === 0) {
    return (
      <div className="rounded-xl border border-white/[0.07] bg-[#111216] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] p-8 text-center">
        <div className="w-10 h-10 mx-auto mb-3 rounded-lg bg-[#181A20] border border-white/[0.08] flex items-center justify-center text-zinc-500">
          <Icon name="HelpCircle" size={18} strokeWidth={1.75} />
        </div>
        <p className="text-sm font-medium text-zinc-200">No matching actions</p>
        <p className="text-xs text-zinc-500 mt-1">
          Try dropping PDF, image, CSV, JSON, or plain text files.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Section Header + Two-Section Tool Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-mono tracking-widest uppercase text-zinc-500">
            Available Actions
          </span>
          <span className="text-[11px] font-mono text-zinc-600 tabular-nums">
            · {visibleActions.length}
          </span>
        </div>

        {hasBothSections && (
          <div className="inline-flex p-0.5 rounded-lg bg-[#09090B] border border-white/[0.08]">
            <button
              type="button"
              onClick={() => {
                setActiveSection('core');
                if (selected && (selected.section ?? 'core') !== 'core') {
                  onSelect(coreActions[0] ?? null);
                }
              }}
              className={`px-2.5 py-1 rounded-md font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                activeSection === 'core'
                  ? 'bg-amber-500 text-zinc-950 font-semibold'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Core ({coreActions.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveSection('pdf-tools');
                if (selected && selected.section !== 'pdf-tools') {
                  onSelect(pdfToolActions[0] ?? null);
                }
              }}
              className={`px-2.5 py-1 rounded-md font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                activeSection === 'pdf-tools'
                  ? 'bg-amber-500 text-zinc-950 font-semibold'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              PDF Tools ({pdfToolActions.length})
            </button>
          </div>
        )}
      </div>

      {/* Expandable Action Cards */}
      <div className="grid grid-cols-1 gap-3">
        {visibleActions.map((action) => {
          const isSelected = selected?.id === action.id;
          const options = action.options ?? [];

          return (
            <div
              key={action.id}
              className={`rounded-xl border transition-all duration-150 overflow-hidden ${
                isSelected
                  ? 'border-amber-500/60 bg-amber-500/[0.03] shadow-[inset_0_1px_0_rgba(245,158,11,0.12)]'
                  : 'border-white/[0.07] bg-[#111216] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)] hover:bg-[#181A20] hover:border-white/[0.14]'
              }`}
            >
              {/* Action header button (safe HTML — no nested interactive controls) */}
              <button
                type="button"
                onClick={() => onSelect(isSelected ? null : action)}
                aria-expanded={isSelected}
                disabled={processing}
                className="w-full flex items-center gap-3.5 p-4 text-left cursor-pointer disabled:cursor-not-allowed focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-amber-500/60"
              >
                <div
                  className={`shrink-0 w-9 h-9 rounded-lg flex items-center justify-center border transition-colors ${
                    isSelected
                      ? 'bg-amber-500/15 border-amber-500/35 text-amber-400'
                      : 'bg-[#181A20] border-white/[0.08] text-zinc-300'
                  }`}
                >
                  <Icon name={action.icon} size={17} strokeWidth={1.85} />
                </div>

                <div className="flex-1 min-w-0">
                  <h3 className="font-heading text-sm font-semibold text-zinc-100 truncate">
                    {action.label}
                  </h3>
                  <p className="text-xs text-zinc-400 truncate mt-0.5">
                    {action.description}
                  </p>
                </div>

                <Icon
                  name="ChevronRight"
                  size={16}
                  strokeWidth={2}
                  className={`shrink-0 transition-transform duration-150 ${
                    isSelected
                      ? 'rotate-90 text-amber-400'
                      : 'text-zinc-500'
                  }`}
                />
              </button>

              {/* Inline expanded configuration & primary execute button */}
              {isSelected && (
                <div className="px-4 pb-4 pt-3 border-t border-white/[0.07] space-y-4 animate-bench-in">
                  {options.length > 0 && (
                    <div className="space-y-3.5">
                      {options.map((opt) => {
                        if (opt.type === 'select') {
                          const current = String(config[opt.key] ?? opt.default ?? '');
                          return (
                            <div key={opt.key} className="space-y-1.5">
                              <span className="block text-xs font-medium text-zinc-300">
                                {opt.label}
                              </span>
                              <SegmentedControl
                                options={opt.options ?? []}
                                selectedValue={current}
                                onChange={(val) => onConfigChange(opt.key, val)}
                              />
                            </div>
                          );
                        }

                        if (opt.type === 'checkbox') {
                          const checked = Boolean(config[opt.key] ?? opt.default ?? false);
                          return (
                            <div key={opt.key}>
                              <ToggleSwitch
                                label={opt.label}
                                checked={checked}
                                onChange={(val) => onConfigChange(opt.key, val)}
                              />
                            </div>
                          );
                        }

                        if (opt.type === 'number') {
                          const num = Number(config[opt.key] ?? opt.default ?? 0);
                          return (
                            <RangeControl
                              key={opt.key}
                              opt={opt}
                              value={num}
                              onChange={(val) => onConfigChange(opt.key, val)}
                            />
                          );
                        }

                        return (
                          <div key={opt.key} className="space-y-1.5">
                            <label
                              htmlFor={`opt-${action.id}-${opt.key}`}
                              className="block text-xs font-medium text-zinc-300"
                            >
                              {opt.label}
                            </label>
                            <input
                              id={`opt-${action.id}-${opt.key}`}
                              type="text"
                              value={String(config[opt.key] ?? opt.default ?? '')}
                              placeholder={opt.placeholder}
                              onChange={(e) => onConfigChange(opt.key, e.target.value)}
                              className="w-full h-11 sm:h-9 px-3 rounded-lg bg-[#09090B] border border-white/[0.09] focus:border-amber-500/60 focus:outline-none focus:ring-1 focus:ring-amber-500/30 font-mono text-base sm:text-xs text-zinc-100 placeholder:text-zinc-600 shadow-[inset_0_1px_2px_rgba(0,0,0,0.45)] transition-colors"
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Full-width tactile Forge Amber execute button */}
                  <button
                    type="button"
                    onClick={onRun}
                    disabled={processing}
                    className="w-full h-11 px-4 rounded-xl flex items-center justify-center gap-2 font-semibold text-sm bg-amber-500 hover:bg-amber-400 active:scale-[0.99] text-zinc-950 shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_1px_2px_rgba(0,0,0,0.5)] transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed disabled:active:scale-100"
                  >
                    {processing ? (
                      <>
                        <Icon name="Loader2" size={16} strokeWidth={2.25} className="animate-spin" />
                        <span>{progressMessage || 'Processing locally…'}</span>
                      </>
                    ) : (
                      <>
                        <Icon name="Play" size={14} strokeWidth={2.5} className="fill-current" />
                        <span>{getExecuteLabel(action, files)}</span>
                        <kbd className="hidden sm:inline-flex kbd-cap-dark ml-1 desktop-kbd-only">↵</kbd>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
