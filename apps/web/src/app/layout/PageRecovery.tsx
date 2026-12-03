import { useEffect, useState } from 'react';

import { Button } from '@/shared/ui/Button';
import { PageHeader } from '@/shared/ui/PageHeader';
import { PageLoader } from '@/shared/ui/PageLoader';
import styles from './ErrorView.module.css';

export function PageRecovery() {
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      // Vite gives the entry module a new URL when its route imports change.
      const key = `page-recovery:${location.pathname}`;
      try {
        if (sessionStorage.getItem(key) !== import.meta.url) {
          sessionStorage.setItem(key, import.meta.url);
          location.reload();
          return;
        }
      } catch {
        // Without a durable retry marker a reload could loop.
      }
      setBlocked(true);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  if (!blocked) return <PageLoader label="Reloading page" />;
  return (
    <div className={styles.page} role="alert">
      <PageHeader title="This page couldn’t load" titleId="page-load-error" />
      <div className={styles.actions}>
        <Button onClick={() => location.reload()}>Reload page</Button>
      </div>
      <a href="/dashboard">Back to Dashboard</a>
    </div>
  );
}
