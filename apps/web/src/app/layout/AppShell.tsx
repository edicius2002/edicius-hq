import { Suspense } from 'react';
import { Outlet, useLocation, useMatch } from 'react-router-dom';

import { TopNav } from '@/app/layout/TopNav';
import { PageMetrics } from '@/app/router/pageMetrics';
import { PageLoader } from '@/shared/ui/PageLoader';

import styles from './AppShell.module.css';

export function AppShell() {
  const pathname = useLocation().pathname;
  const dashboard = useMatch('/dashboard');
  const finance = useMatch('/finance');
  const isSeace = pathname.startsWith('/seace');
  const prices = /^\/precios-pe\/?$/.test(pathname);
  return (
    <div
      className={`${styles.shell} ${finance ? styles.financeShell : ''} ${dashboard ? styles.dashboardShell : ''}`}
    >
      <TopNav />
      <main
        className={`${styles.main} ${isSeace ? styles.fullBleed : ''} ${prices ? styles.prices : ''}`}
      >
        <Suspense key={pathname.split('/')[1]} fallback={<PageLoader />}>
          <Outlet />
          {import.meta.env.VITE_HQ_METRICS === 'true' && <PageMetrics />}
        </Suspense>
      </main>
    </div>
  );
}
