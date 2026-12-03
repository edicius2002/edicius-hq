import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { RouteErrorPage } from './RouteErrorPage';
import { PageModuleError } from './pageLoadError';

afterEach(() => vi.unstubAllGlobals());

it.each([
  new TypeError("Cannot read properties of null (reading 'default')"),
  new PageModuleError(new Error('Unable to preload CSS')),
])('recovers once for the current version when a page fails with %s', async (error) => {
  const reload = vi.fn();
  vi.stubGlobal('location', { pathname: '/finance', reload });
  sessionStorage.setItem('page-recovery:/finance', '/assets/index-old.js');
  function visit() {
    const router = createMemoryRouter(
      [
        {
          path: '/finance',
          element: <div />,
          hydrateFallbackElement: <div />,
          loader() {
            throw error;
          },
          errorElement: <RouteErrorPage />,
        },
      ],
      { initialEntries: ['/finance'] },
    );
    return render(
      <StrictMode>
        <RouterProvider router={router} />
      </StrictMode>,
    );
  }
  const first = visit();
  expect(await screen.findByRole('status', { name: 'Reloading page' })).toBeVisible();
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  first.unmount();
  visit();
  const retry = await screen.findByRole('button', { name: 'Reload page' });
  expect(retry).toBeVisible();
  expect(screen.queryByText(/Cannot read properties/)).toBeNull();
  expect(reload).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  expect(reload).toHaveBeenCalledTimes(2);
});
