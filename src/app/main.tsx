import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { AppRoot } from './App';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <AppRoot />
    </React.StrictMode>,
  );
}
