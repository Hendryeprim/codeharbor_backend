import prisma from '../database/prisma.js';

const LEGACY_AUTO_TITLES = [
  'Data Analytics & Business Intelligence Dashboard',
  'Enterprise Oracle & PostgreSQL PL/SQL Stored Procedures Suite',
  'Enterprise Banking & Relational Database System',
  'Java Enterprise Microservices & Spring Boot System',
  'Automated QA Test Suite & Quality Assurance Pipeline',
  'Generative AI & Autonomous Agent Workflow System',
  'Python Enterprise Backend & REST API Platform',
];

async function main() {
  const candidates = await prisma.project.findMany({
    where: {
      title: { in: LEGACY_AUTO_TITLES },
      status: 'ASSIGNED',
      progress: 0,
      submissions: { none: {} },
    },
    select: { id: true, title: true },
  });

  if (candidates.length === 0) {
    console.log('No legacy auto-assigned projects found.');
    return;
  }

  const ids = candidates.map((c) => c.id);
  const res = await prisma.project.deleteMany({
    where: { id: { in: ids } },
  });
  console.log(`Deleted ${res.count} legacy auto-assigned default project(s).`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('Cleanup failed:', err);
    process.exit(1);
  });
