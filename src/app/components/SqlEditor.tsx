import React, { useEffect, useRef } from 'react';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { EditorView, keymap, placeholder as cmPlaceholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { sql, MySQL, PostgreSQL, SQLite } from '@codemirror/lang-sql';
import { HighlightStyle, defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { autocompletion } from '@codemirror/autocomplete';
import type { DbKind } from '../types';

interface Props {
  value: string;
  onChange: (next: string) => void;
  kind?: DbKind;
  mode?: 'sql' | 'script';
  schema?: Record<string, string[]>;
  placeholder?: string;
  onRunAll?: () => void;
  onRunSelection?: (selected: string) => void;
}

const LIGHT_HEX_TO_CSS_VAR: Record<string, string> = {
  '#404740': 'var(--syn-meta)',
  '#708': 'var(--syn-keyword)',
  '#219': 'var(--syn-atom)',
  '#164': 'var(--syn-literal)',
  '#a11': 'var(--syn-string)',
  '#e40': 'var(--syn-escape)',
  '#00f': 'var(--syn-var)',
  '#30a': 'var(--syn-local)',
  '#085': 'var(--syn-type)',
  '#167': 'var(--syn-class)',
  '#256': 'var(--syn-macro)',
  '#00c': 'var(--syn-prop)',
  '#940': 'var(--syn-comment)',
  '#f00': 'var(--syn-invalid)',
};

// Re-map defaultHighlightStyle tags to CSS custom properties so light/dark host themes stay legible with zero extra deps
const adaptiveHighlightStyle = HighlightStyle.define(
  defaultHighlightStyle.specs.map((spec) => {
    const mapped = typeof spec.color === 'string' ? LIGHT_HEX_TO_CSS_VAR[spec.color] : undefined;
    return mapped ? { ...spec, color: mapped } : spec;
  }),
);

function dialectFor(kind?: DbKind) {
  if (kind === 'mysql') return MySQL;
  if (kind === 'postgresql') return PostgreSQL;
  return SQLite;
}

function buildLanguageExtensions(
  mode: 'sql' | 'script' | undefined,
  kind: DbKind | undefined,
  schema: Record<string, string[]> | undefined,
) {
  const useSql = mode !== 'script' && kind !== 'redis' && kind !== 'mongodb';
  return useSql ? [sql({ dialect: dialectFor(kind), schema }), autocompletion()] : [];
}

export const SqlEditor: React.FC<Props> = ({
  value,
  onChange,
  kind,
  mode,
  schema,
  placeholder,
  onRunAll,
  onRunSelection,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompRef = useRef<Compartment>(new Compartment());
  const placeholderCompRef = useRef<Compartment>(new Compartment());
  const callbacksRef = useRef({ onChange, onRunAll, onRunSelection });
  callbacksRef.current = { onChange, onRunAll, onRunSelection };

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const runKeymap = Prec.highest(
      keymap.of([
        {
          key: 'Mod-Enter',
          run: () => {
            callbacksRef.current.onRunAll?.();
            return true;
          },
        },
        {
          key: 'Mod-Shift-Enter',
          run: (view) => {
            const sel = view.state.selection.main;
            const text = sel.empty ? view.state.doc.toString() : view.state.sliceDoc(sel.from, sel.to);
            callbacksRef.current.onRunSelection?.(text);
            return true;
          },
        },
      ]),
    );

    const theme = EditorView.theme({
      '&': {
        height: '100%',
        fontSize: '12.5px',
        fontFamily: 'var(--font-mono)',
        backgroundColor: 'var(--bg-primary)',
        color: 'var(--text-primary)',
      },
      '.cm-scroller': {
        overflow: 'auto',
        fontFamily: 'var(--font-mono)',
      },
      '.cm-content': {
        caretColor: 'var(--text-primary)',
        padding: '8px 0',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--bg-secondary)',
        color: 'var(--text-tertiary)',
        borderRight: '1px solid var(--border-secondary)',
      },
      '.cm-activeLine': {
        backgroundColor: 'color-mix(in srgb, var(--bg-info) 25%, transparent)',
      },
      '.cm-tooltip.cm-tooltip-autocomplete': {
        backgroundColor: 'var(--bg-secondary)',
        border: '1px solid var(--border-primary)',
        color: 'var(--text-primary)',
      },
      '.cm-tooltip-autocomplete ul li[aria-selected]': {
        backgroundColor: 'var(--bg-info)',
        color: 'var(--text-info)',
      },
      '&.cm-focused': {
        outline: 'none',
      },
    });

    const state = EditorState.create({
      doc: value,
      extensions: [
        runKeymap,
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        syntaxHighlighting(adaptiveHighlightStyle),
        langCompRef.current.of(buildLanguageExtensions(mode, kind, schema)),
        placeholderCompRef.current.of(placeholder ? cmPlaceholder(placeholder) : []),
        theme,
        EditorView.lineWrapping,
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            callbacksRef.current.onChange(u.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: el });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Mount EditorView once; dynamic dialect/mode/schema/placeholder updates use Compartment.reconfigure
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: langCompRef.current.reconfigure(buildLanguageExtensions(mode, kind, schema)),
    });
  }, [kind, mode, schema]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: placeholderCompRef.current.reconfigure(placeholder ? cmPlaceholder(placeholder) : []),
    });
  }, [placeholder]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur !== value) {
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: value },
      });
    }
  }, [value]);

  return (
    <div
      ref={hostRef}
      style={{
        height: '100%',
        width: '100%',
        border: '1px solid var(--border-primary)',
        borderRadius: 6,
        overflow: 'hidden',
      }}
    />
  );
};
