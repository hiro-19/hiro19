// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { validProperties } from '../../../tracking/core.ts';
import { studioEvents } from '../../../tracking/events.ts';

const sent: { event: string; properties: Record<string, unknown> }[] = [];
vi.mock('./tracking', async importOriginal => ({
  ...await importOriginal<typeof import('./tracking')>(),
  trackMotion: vi.fn(async (event: string, properties: Record<string, unknown>) => { sent.push({ event, properties }); return 'queued'; }),
}));
const { CloudEmptyModelsNotice } = await import('./ProviderSetupNotice');
const { I18nProvider } = await import('../i18n/I18n');
const { consumeExternalCheckoutPending } = await import('./entitlementModalBus');
await (await import('./reporting')).loadReportingTransport();

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = '';
  sent.length = 0;
});

it('reports the od_entry_id of the opened Upgrade to Plus address on the view_plans click', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => root!.render(<I18nProvider initialLocale="en"><CloudEmptyModelsNotice consoleUrl="https://open-design.ai/cloud" onOpenSubscription={() => {}} /></I18nProvider>));
  const link = [...container.querySelectorAll<HTMLAnchorElement>('a')].find(a => a.textContent?.includes('Upgrade to Plus'))!;
  link.addEventListener('click', event => event.preventDefault());
  await act(async () => { link.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })); });
  await act(async () => { link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 })); });
  const entryId = new URL(link.href).searchParams.get('od_entry_id');
  expect(entryId).toBeTruthy();
  const click = sent.filter(row => row.event === 'ui_click').at(-1)!;
  expect(click.properties).toMatchObject({ area: 'provider_detail', element: 'view_plans', entry_id: entryId });
  expect(validProperties(studioEvents, click.event, click.properties)).toBe(true);
  expect(consumeExternalCheckoutPending()).toMatchObject({ hookId: 'studio_free_gate', entryId });
});
