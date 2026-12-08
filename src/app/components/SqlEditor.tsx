import React, { useEffect, useRef } from 'react';
import { EditorState, Prec } from '@codemirror/state';
import { EditorView, keymap, placeholder as cmPlaceholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { sql, MySQL, PostgreSQL, SQLite } from '@codemirror/lang-sql';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { autocompletion } from '@codemirror/autocomplete';
import type { DbKind } from '../types';

interface Props {
  value: string;
  onChange: (next: string) => void;
  kind?: DbKind;
  schema?: Record<string, string[]>;
  placeholder?: string;
  onRunAll?: () => void;
  onRunSelection?: (selected: string) => void;
}

function dialectFor(kind?: DbKind) {
  if (kind === 'mysql') return MySQL;
  if (kind === 'postgresql') return PostgreSQL;
  return SQLite;
}

export const SqlEditor: React.FC<Props> = ({
  value,
  onChange,
  kind,
  schema,
  placeholder,
  onRunAll,
  onRunSelection,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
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
      '&.cm-focused': {
        outline: 'none',
      },
    });

    const isSql = kind !== 'redis' && kind !== 'mongodb';

    const state = EditorState.create({
      doc: value,
      extensions: [
        runKeymap,
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        ...(isSql ? [sql({ dialect: dialectFor(kind), schema }), autocompletion()] : []),
        ...(placeholder ? [cmPlaceholder(placeholder)] : []),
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
    // Re-init editor when dialect/schema changes
  }, [kind, schema, placeholder]);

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
