import type { Metadata } from 'next';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  alternates: null,
  robots: { index: false, follow: true },
};

export default function ResultsLayout({ children }: { children: ReactNode }) {
  return children;
}
