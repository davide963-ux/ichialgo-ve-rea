import { Link } from 'react-router-dom';
import { EmptyState } from '../components/EmptyState';
import { NOT_FOUND } from '../config/seo';
import { useSeo } from '../hooks/useSeo';

export function NotFound() {
  useSeo(NOT_FOUND);
  return (
    <main className="page">
      <section className="panel">
        <EmptyState icon="plug" title="This page does not exist" action={<Link className="btn" to="/">Go to dashboard</Link>} />
      </section>
    </main>
  );
}
