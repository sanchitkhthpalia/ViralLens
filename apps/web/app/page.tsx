'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useSession } from '../components/session';

/** Sends people to their library, or to log in. */
export default function HomePage() {
  const { user } = useSession();
  const router = useRouter();
  useEffect(() => {
    if (user !== undefined) router.replace(user ? '/library' : '/login');
  }, [user, router]);
  return null;
}
