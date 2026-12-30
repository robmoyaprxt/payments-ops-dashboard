import type { ReactNode } from 'react';
import './globals.css';

export const metadata = {
  title: 'Payments operations',
  description: 'Near real-time operations view of the last 24 hours',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
