import '@fontsource-variable/public-sans';
import './style.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Demo } from './Demo.tsx';
import { Details } from './Details.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Demo />
    <Details />
  </StrictMode>,
);
