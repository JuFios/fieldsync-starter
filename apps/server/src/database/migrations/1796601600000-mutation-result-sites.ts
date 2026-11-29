import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `mutation_results.sites`: for a rejection, the sites of the rows the mutator saw, whose data its
 * message and details may show (a field's current value, a status, a quantity). A copy of the
 * mutation is answered with them only while the user still has access to every one of these sites
 * (task 3.3.4). NULL for results stored before; such a rejection is answered without its message and
 * details, since the sites it showed are not known. A nullable column without a default changes only
 * the catalog.
 */
export class MutationResultSites1796601600000 implements MigrationInterface {
  name = 'MutationResultSites1796601600000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE mutation_results ADD COLUMN sites uuid[]`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE mutation_results DROP COLUMN sites`);
  }
}
