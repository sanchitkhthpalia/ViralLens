import { Suspense } from 'react';
import { AuthForm } from '../../components/auth-form';

export default function Page() {
  // useSearchParams needs a Suspense boundary.
  return (
    <Suspense>
      <AuthForm mode="signup" />
    </Suspense>
  );
}
