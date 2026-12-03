import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RouteEditor } from './RouteEditor';
import { sharedQueryWrapper } from '@/test/queryWrapper';

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/shared/supabase/client', () => ({ supabase: { rpc } }));
import { searchAirports } from '@/features/airfare/data/supabaseAirfare';

describe('RouteEditor airport search transport', () => {
  it('uses the owner airport search RPC', async () => {
    rpc.mockResolvedValue({ data: { query: 'lim', matches: [] }, error: null });
    await searchAirports('lim', { limit: 8 });
    expect(rpc).toHaveBeenCalledWith('search_owner_airports', { p_query: 'lim', p_limit: 8 });
  });
});

const route = { origin: 'LIM', destination: 'MAD', months: ['2026-12'], currency: 'USD' };

function mockLookup(
  answer: (code: string) => ReturnType<typeof result> | Promise<ReturnType<typeof result>>,
) {
  rpc.mockImplementation((_name, { p_query }) => ({
    abortSignal: () => Promise.resolve(answer(p_query)),
  }));
}

function renderEditor() {
  const onSave = vi.fn();
  render(
    <RouteEditor
      today="2026-11-30"
      editing={route}
      watched={[]}
      onSave={onSave}
      onAdd={vi.fn()}
      onCancel={vi.fn()}
    />,
    { wrapper: sharedQueryWrapper() },
  );
  return onSave;
}

function editDestination(code: string) {
  const save = renderEditor();
  fireEvent.change(screen.getByLabelText('Destination'), { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  return save;
}

function result(code: string) {
  return { data: { matches: [{ code, city: '', country: '', name: code }] }, error: null };
}

it('shows months with upcoming fares for the edited pair and keeps unavailable picks removable', async () => {
  rpc.mockImplementation((name, { p_destination }) => ({
    abortSignal: async () => ({
      data:
        name === 'read_owner_airfare_calendar'
          ? {
              horizon: {
                prices: [
                  {
                    departureDate: p_destination === 'MAD' ? '2027-01-03' : '2026-12-10',
                    price: 120,
                  },
                ],
              },
            }
          : { matches: [] },
      error: null,
    }),
  }));
  const save = renderEditor();
  await waitFor(() => expect(screen.getByLabelText('Departure year')).toHaveTextContent(/^2027$/));
  expect(screen.queryByRole('button', { name: 'December 2026' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Remove December 2026/ })).toBeEnabled();
  fireEvent.change(screen.getByLabelText('Destination'), { target: { value: 'CUZ' } });
  await waitFor(() => expect(screen.getByLabelText('Departure year')).toHaveTextContent(/^2026$/));
  expect(screen.getByRole('button', { name: 'December 2026' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(save).not.toHaveBeenCalled();
});

it('rejects a typed destination even if the search finds a different airport', async () => {
  mockLookup((code) => result(code === 'LIM' ? 'LIM' : 'MAD'));
  const save = editDestination('ZZZ');
  expect(await screen.findByRole('alert')).toHaveTextContent(/destination.*catalog/i);
  expect(save).not.toHaveBeenCalled();
});

it('discards an in-flight save when another letter changes', async () => {
  let finish!: (response: ReturnType<typeof result>) => void;
  mockLookup((code) =>
    code === 'CUZ'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(result('LIM')),
  );
  const save = editDestination('CUZ');
  await waitFor(() => expect(finish).toBeDefined());
  fireEvent.change(screen.getByLabelText('Destination'), { target: { value: 'ZZZ' } });
  await act(async () => finish(result('CUZ')));
  expect(save).not.toHaveBeenCalled();
});

it('invalidates a selection as soon as the user edits the picked code', async () => {
  mockLookup((query) => result(query === 'LIM' ? 'LIM' : 'CUZ'));
  const save = renderEditor();
  const destination = screen.getByLabelText('Destination');
  fireEvent.change(destination, { target: { value: 'Cusco' } });
  fireEvent.click(await screen.findByRole('option', { name: /CUZ/ }));
  expect(destination).toHaveValue('CUZ');
  fireEvent.change(destination, { target: { value: 'CUX' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/destination.*catalog/i);
  expect(save).not.toHaveBeenCalled();
});

it('retains the draft and finishes the requested save when the lookup recovers', async () => {
  rpc.mockReturnValue({
    abortSignal: () => Promise.resolve({ data: null, error: { code: 'offline' } }),
  });
  const save = editDestination('cuz');
  await waitFor(() =>
    expect(rpc).toHaveBeenCalledWith('search_owner_airports', { p_query: 'CUZ', p_limit: 8 }),
  );
  expect(screen.getByRole('button', { name: 'Checking airports' })).toBeDisabled();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();
  mockLookup(result);
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith('LIM|MAD', { ...route, destination: 'CUZ' }),
  );
});
