import { Suspense } from 'react';
import { Outlet, useLocation, useMatch } from 'react-router-dom';

import { TopNav } from '@/app/layout/TopNav';
import { PageSkeleton } from '@/shared/ui/PageSkeleton';
import { pageSkeletonForPath } from '@/shared/ui/pageSkeletonForPath';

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
        <Suspense fallback={<PageSkeleton page={pageSkeletonForPath(pathname)} />}>
          <Outlet />
        </Suspense>
      </main>
    </div>
  );
}
