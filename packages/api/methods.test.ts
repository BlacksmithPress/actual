import * as fs from 'fs/promises';
import * as path from 'path';

import { waitOnSchedulesService } from '@actual-app/core/server/schedules/app';
import type { RuleEntity } from '@actual-app/core/types/models';
import { vi } from 'vitest';

import * as api from './index';

declare global {
  var IS_TESTING: boolean;
  var currentMonth: string | null;
}

// In tests we run from source; loot-core's API fs uses __dirname (for the built dist/).
// Mock the fs so path constants point at loot-core package root where migrations live.
vi.mock(
  '../loot-core/src/platform/server/fs/index.api',
  async importOriginal => {
    const actual = (await importOriginal()) as Record<string, unknown>;
    const pathMod = await import('path');
    const lootCoreRoot = pathMod.join(__dirname, '..', 'loot-core');
    return {
      ...actual,
      migrationsPath: pathMod.join(lootCoreRoot, 'migrations'),
      bundledDatabasePath: pathMod.join(lootCoreRoot, 'default-db.sqlite'),
      demoBudgetPath: pathMod.join(lootCoreRoot, 'demo-budget'),
    };
  },
);

const budgetName = 'test-budget';

global.IS_TESTING = true;

beforeEach(async () => {
  const budgetPath = path.join(__dirname, '/mocks/budgets/', budgetName);
  await fs.rm(budgetPath, { force: true, recursive: true });

  await createTestBudget('default-budget-template', budgetName);
  await api.init({
    dataDir: path.join(__dirname, '/mocks/budgets/'),
  });
});

afterEach(async () => {
  global.currentMonth = null;
  await api.shutdown();
});

async function createTestBudget(templateName: string, name: string) {
  const templatePath = path.join(
    __dirname,
    '/../loot-core/src/mocks/files',
    templateName,
  );
  const budgetPath = path.join(__dirname, '/mocks/budgets/', name);

  await fs.mkdir(budgetPath);
  await fs.copyFile(
    path.join(templatePath, 'metadata.json'),
    path.join(budgetPath, 'metadata.json'),
  );
  await fs.copyFile(
    path.join(templatePath, 'db.sqlite'),
    path.join(budgetPath, 'db.sqlite'),
  );
}

describe('API setup and teardown', () => {
  // A sync starts the schedules service in the background; closing the
  // budget must wait for it instead of closing the database under it
  test('closes the budget while the schedules service is running', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    // A failed run is reported through logger.error, which writes here
    const consoleError = vi.spyOn(console, 'error');
    let errors: unknown[][] = [];
    try {
      await api.loadBudget(budgetName);
      // As api.shutdown does: the sync starts the service, then the budget closes
      await api.internal!.send('sync');
      await api.internal!.send('close-budget');
      // Let the run finish, so a failure from a too-early close is logged
      await waitOnSchedulesService();
    } finally {
      process.off('unhandledRejection', onRejection);
      // Read before restoring, which clears the recorded calls
      errors = [...consoleError.mock.calls];
      consoleError.mockRestore();
    }
    expect(rejections).toEqual([]);
    expect(
      // Paycheck runs started at load or by the sync are waited on too
      errors.filter(([message]) =>
        /(Schedules service|Paycheck schedule \w+) failed/.test(
          String(message),
        ),
      ),
    ).toEqual([]);
  });

  // apis: loadBudget, getBudgetMonths
  test('successfully loads budget', async () => {
    await expect(api.loadBudget(budgetName)).resolves.toBeUndefined();

    await expect(api.getBudgetMonths()).resolves.toMatchSnapshot();
  });
});

describe('API budget import/export', () => {
  const importedBudgetIds = new Set<string>();

  beforeEach(async () => {
    await api.loadBudget(budgetName);
  });

  afterEach(async () => {
    // Close any budget loaded by an import before removing its files
    await api.shutdown();

    for (const id of importedBudgetIds) {
      await fs.rm(path.join(__dirname, '/mocks/budgets/', id), {
        force: true,
        recursive: true,
      });
    }
    importedBudgetIds.clear();
  });

  // apis: exportBudget, importBudget
  test('exportBudget returns bytes that importBudget loads back', async () => {
    const accountId = await api.createAccount({ name: 'round-trip' }, 0);
    await api.addTransactions(accountId, [
      { date: '2023-10-01', amount: 1234, notes: 'round-trip transaction' },
    ]);

    const data = await api.exportBudget();
    expect(data).toBeInstanceOf(Uint8Array);
    expect(data.length).toBeGreaterThan(0);

    const { id } = await api.importBudget(data);
    expect(id).toBeTruthy();
    importedBudgetIds.add(id);

    // The imported budget is now the loaded one; verify the data
    // survived the round-trip
    const accounts = await api.getAccounts();
    expect(accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: accountId, name: 'round-trip' }),
      ]),
    );

    const transactions = await api.getTransactions(
      accountId,
      '2023-10-01',
      '2023-10-31',
    );
    expect(transactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          amount: 1234,
          notes: 'round-trip transaction',
        }),
      ]),
    );
  });

  // apis: exportBudget, importBudget
  test('importBudget imports from a file path', async () => {
    const data = await api.exportBudget();
    const filepath = path.join(__dirname, '/mocks/budgets/', 'export.zip');
    await fs.writeFile(filepath, data);

    try {
      const { id } = await api.importBudget(filepath);
      expect(id).toBeTruthy();
      importedBudgetIds.add(id);
    } finally {
      await fs.rm(filepath, { force: true });
    }
  });

  // apis: importBudget
  test('importBudget rejects with an Error on failure', async () => {
    await expect(api.importBudget('/does/not/exist.zip')).rejects.toThrow(
      /^Error importing budget:/,
    );

    await expect(api.importBudget(new Uint8Array([1, 2, 3]))).rejects.toThrow(
      /^Error importing budget:/,
    );
  });
});

describe('API CRUD operations', () => {
  beforeEach(async () => {
    // load test budget
    await api.loadBudget(budgetName);
  });

  // api: getBudgets
  test('getBudgets', async () => {
    const budgets = await api.getBudgets();
    expect(budgets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'test-budget',
          name: 'Default Test Db',
        }),
      ]),
    );
  });

  // apis: getCategoryGroups, createCategoryGroup, updateCategoryGroup, deleteCategoryGroup
  test('CategoryGroups: successfully update category groups', async () => {
    const month = '2023-10';
    global.currentMonth = month;

    // get existing category groups
    const groups = await api.getCategoryGroups();
    expect(groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hidden: false,
          id: 'fc3825fd-b982-4b72-b768-5b30844cf832',
          is_income: false,
          name: 'Usual Expenses',
        }),
        expect.objectContaining({
          hidden: false,
          id: 'a137772f-cf2f-4089-9432-822d2ddc1466',
          is_income: false,
          name: 'Investments and Savings',
        }),
        expect.objectContaining({
          hidden: false,
          id: '2E1F5BDB-209B-43F9-AF2C-3CE28E380C00',
          is_income: true,
          name: 'Income',
        }),
      ]),
    );

    // create our test category group
    const mainGroupId = await api.createCategoryGroup({
      name: 'test-group',
    });

    let budgetMonth = await api.getBudgetMonth(month);
    expect(budgetMonth.categoryGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: mainGroupId,
        }),
      ]),
    );

    // update group
    await api.updateCategoryGroup(mainGroupId, {
      name: 'update-tests',
    });

    budgetMonth = await api.getBudgetMonth(month);
    expect(budgetMonth.categoryGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: mainGroupId,
        }),
      ]),
    );

    // delete group
    await api.deleteCategoryGroup(mainGroupId);

    budgetMonth = await api.getBudgetMonth(month);
    expect(budgetMonth.categoryGroups).toEqual(
      expect.arrayContaining([
        expect.not.objectContaining({
          id: mainGroupId,
        }),
      ]),
    );
  });

  // apis: createCategory, getCategories, updateCategory, deleteCategory
  test('Categories: successfully update categories', async () => {
    const month = '2023-10';
    global.currentMonth = month;

    // create our test category group
    const mainGroupId = await api.createCategoryGroup({
      name: 'test-group',
    });
    const secondaryGroupId = await api.createCategoryGroup({
      name: 'test-secondary-group',
    });
    const categoryId = await api.createCategory({
      name: 'test-budget',
      group_id: mainGroupId,
    });
    const categoryIdHidden = await api.createCategory({
      name: 'test-budget-hidden',
      group_id: mainGroupId,
      hidden: true,
    });

    let categories = await api.getCategories();
    expect(categories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: categoryId,
          name: 'test-budget',
          hidden: false,
          group_id: mainGroupId,
        }),
        expect.objectContaining({
          id: categoryIdHidden,
          name: 'test-budget-hidden',
          hidden: true,
          group_id: mainGroupId,
        }),
      ]),
    );

    // update/move category
    await api.updateCategory(categoryId, {
      name: 'updated-budget',
      group_id: secondaryGroupId,
    });

    await api.updateCategory(categoryIdHidden, {
      name: 'updated-budget-hidden',
      group_id: secondaryGroupId,
      hidden: false,
    });

    categories = await api.getCategories();
    expect(categories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: categoryId,
          name: 'updated-budget',
          hidden: false,
          group_id: secondaryGroupId,
        }),
        expect.objectContaining({
          id: categoryIdHidden,
          name: 'updated-budget-hidden',
          hidden: false,
          group_id: secondaryGroupId,
        }),
      ]),
    );

    // delete categories
    await api.deleteCategory(categoryId);

    expect(categories).toEqual(
      expect.arrayContaining([
        expect.not.objectContaining({
          id: categoryId,
        }),
      ]),
    );
  });

  // apis: setBudgetAmount, setBudgetCarryover, getBudgetMonth
  test('Budgets: successfully update budgets', async () => {
    const month = '2023-10';
    global.currentMonth = month;

    // create some new categories to test with
    const groupId = await api.createCategoryGroup({
      name: 'tests',
    });
    const categoryId = await api.createCategory({
      name: 'test-budget',
      group_id: groupId,
    });

    await api.setBudgetAmount(month, categoryId, 100);
    await api.setBudgetCarryover(month, categoryId, true);

    const budgetMonth = await api.getBudgetMonth(month);
    expect(budgetMonth.categoryGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: groupId,
          categories: expect.arrayContaining([
            expect.objectContaining({
              id: categoryId,
              budgeted: 100,
              carryover: true,
            }),
          ]),
        }),
      ]),
    );
  });

  //apis: createAccount, getAccounts, updateAccount, closeAccount, deleteAccount, reopenAccount, getAccountBalance
  test('Accounts: successfully complete account operators', async () => {
    const accountId1 = await api.createAccount(
      { name: 'test-account1', offbudget: true },
      1000,
    );
    const accountId2 = await api.createAccount({ name: 'test-account2' }, 0);
    let accounts = await api.getAccounts();

    // accounts successfully created
    expect(accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: accountId1,
          name: 'test-account1',
          offbudget: true,
        }),
        expect.objectContaining({ id: accountId2, name: 'test-account2' }),
      ]),
    );

    expect(await api.getAccountBalance(accountId1)).toEqual(1000);
    expect(await api.getAccountBalance(accountId2)).toEqual(0);

    await api.updateAccount(accountId1, { offbudget: false });
    await api.closeAccount(accountId1, accountId2);
    await api.deleteAccount(accountId2);

    // accounts successfully updated, and one of them deleted
    accounts = await api.getAccounts();
    expect(accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: accountId1,
          name: 'test-account1',
          closed: true,
          offbudget: false,
        }),
        expect.not.objectContaining({ id: accountId2 }),
      ]),
    );

    await api.reopenAccount(accountId1);

    // the non-deleted account is reopened
    accounts = await api.getAccounts();
    expect(accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: accountId1,
          name: 'test-account1',
          closed: false,
        }),
      ]),
    );
  });

  // apis: createPayee, getPayees, updatePayee, deletePayee
  test('Payees: successfully update payees', async () => {
    const payeeId1 = await api.createPayee({ name: 'test-payee1' });
    const payeeId2 = await api.createPayee({ name: 'test-payee2' });
    let payees = await api.getPayees();

    // payees successfully created
    expect(payees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: payeeId1,
          name: 'test-payee1',
        }),
        expect.objectContaining({
          id: payeeId2,
          name: 'test-payee2',
        }),
      ]),
    );

    await api.updatePayee(payeeId1, { name: 'test-updated-payee' });
    await api.deletePayee(payeeId2);

    // confirm update and delete were successful
    payees = await api.getPayees();
    expect(payees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: payeeId1,
          name: 'test-updated-payee',
        }),
        expect.not.objectContaining({
          name: 'test-payee1',
        }),
        expect.not.objectContaining({
          id: payeeId2,
        }),
      ]),
    );
  });

  // apis: createTag, getTags, updateTag, deleteTag
  test('Tags: successfully complete tag operations', async () => {
    // Create tags
    const tagId1 = await api.createTag({ tag: 'test-tag1', color: '#ff0000' });
    const tagId2 = await api.createTag({
      tag: 'test-tag2',
      description: 'A test tag',
    });

    let tags = await api.getTags();
    expect(tags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: tagId1,
          tag: 'test-tag1',
          color: '#ff0000',
        }),
        expect.objectContaining({
          id: tagId2,
          tag: 'test-tag2',
          description: 'A test tag',
        }),
      ]),
    );

    // Update tag
    await api.updateTag(tagId1, { tag: 'updated-tag', color: '#00ff00' });
    tags = await api.getTags();
    expect(tags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: tagId1,
          tag: 'updated-tag',
          color: '#00ff00',
        }),
      ]),
    );

    // Delete tag
    await api.deleteTag(tagId2);
    tags = await api.getTags();
    expect(tags).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: tagId2 })]),
    );
  });

  test('Tags: create tag with minimal fields', async () => {
    const tagId = await api.createTag({ tag: 'minimal-tag' });
    const tags = await api.getTags();
    expect(tags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: tagId,
          tag: 'minimal-tag',
          color: null,
          description: null,
        }),
      ]),
    );
  });

  test('Tags: update single field only', async () => {
    const tagId = await api.createTag({ tag: 'original', color: '#ff0000' });

    // Update only color, tag and description should remain unchanged
    await api.updateTag(tagId, { color: '#00ff00' });

    const tags = await api.getTags();
    expect(tags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: tagId,
          tag: 'original',
          color: '#00ff00',
          description: null,
        }),
      ]),
    );
  });

  test('Tags: handle null values correctly', async () => {
    const tagId = await api.createTag({
      tag: 'with-nulls',
      color: null,
      description: null,
    });

    const tags = await api.getTags();
    expect(tags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: tagId,
          color: null,
          description: null,
        }),
      ]),
    );
  });

  test('Tags: clear optional field', async () => {
    const tagId = await api.createTag({
      tag: 'clearable',
      color: '#ff0000',
      description: 'will be cleared',
    });

    // Clear color by setting to null
    await api.updateTag(tagId, { color: null });

    let tags = await api.getTags();
    expect(tags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: tagId,
          tag: 'clearable',
          color: null,
          description: 'will be cleared',
        }),
      ]),
    );

    // Clear description by setting to null
    await api.updateTag(tagId, { description: null });

    tags = await api.getTags();
    expect(tags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: tagId,
          tag: 'clearable',
          color: null,
          description: null,
        }),
      ]),
    );
  });

  // apis: getNote, updateNote
  test('Notes: successfully get and update note', async () => {
    const categories = await api.getCategories();
    const categoryId = categories[0].id;

    // No note exists initially
    const initial = await api.getNote(categoryId);
    expect(initial).toBeNull();

    // Set a note
    await api.updateNote(categoryId, 'Test note content');
    const afterSet = await api.getNote(categoryId);
    expect(afterSet).toEqual({ id: categoryId, note: 'Test note content' });

    // Update the note
    await api.updateNote(categoryId, 'Updated note content');
    const afterUpdate = await api.getNote(categoryId);
    expect(afterUpdate).toEqual({
      id: categoryId,
      note: 'Updated note content',
    });
  });

  // apis: getRules, getPayeeRules, createRule, updateRule, deleteRule
  test('Rules: successfully update rules', async () => {
    await api.createPayee({ name: 'test-payee' });
    await api.createPayee({ name: 'test-payee2' });

    // create our test rules
    const rule = await api.createRule({
      stage: 'pre',
      conditionsOp: 'and',
      conditions: [
        {
          field: 'payee',
          op: 'is',
          value: 'test-payee',
        },
      ],
      actions: [
        {
          op: 'set',
          field: 'category',
          value: 'fc3825fd-b982-4b72-b768-5b30844cf832',
        },
      ],
    });
    const rule2 = await api.createRule({
      stage: 'pre',
      conditionsOp: 'and',
      conditions: [
        {
          field: 'payee',
          op: 'is',
          value: 'test-payee2',
        },
      ],
      actions: [
        {
          op: 'set',
          field: 'category',
          value: 'fc3825fd-b982-4b72-b768-5b30844cf832',
        },
      ],
    });

    // get existing rules
    const rules = await api.getRules();
    expect(rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actions: expect.arrayContaining([
            expect.objectContaining({
              field: 'category',
              op: 'set',
              type: 'id',
              value: 'fc3825fd-b982-4b72-b768-5b30844cf832',
            }),
          ]),
          conditions: expect.arrayContaining([
            expect.objectContaining({
              field: 'payee',
              op: 'is',
              type: 'id',
              value: 'test-payee2',
            }),
          ]),
          conditionsOp: 'and',
          id: rule2.id,
          stage: 'pre',
        }),
        expect.objectContaining({
          actions: expect.arrayContaining([
            expect.objectContaining({
              field: 'category',
              op: 'set',
              type: 'id',
              value: 'fc3825fd-b982-4b72-b768-5b30844cf832',
            }),
          ]),
          conditions: expect.arrayContaining([
            expect.objectContaining({
              field: 'payee',
              op: 'is',
              type: 'id',
              value: 'test-payee',
            }),
          ]),
          conditionsOp: 'and',
          id: rule.id,
          stage: 'pre',
        }),
      ]),
    );

    // get by payee
    expect(await api.getPayeeRules('test-payee')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actions: expect.arrayContaining([
            expect.objectContaining({
              field: 'category',
              op: 'set',
              type: 'id',
              value: 'fc3825fd-b982-4b72-b768-5b30844cf832',
            }),
          ]),
          conditions: expect.arrayContaining([
            expect.objectContaining({
              field: 'payee',
              op: 'is',
              type: 'id',
              value: 'test-payee',
            }),
          ]),
          conditionsOp: 'and',
          id: rule.id,
          stage: 'pre',
        }),
      ]),
    );

    expect(await api.getPayeeRules('test-payee2')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actions: expect.arrayContaining([
            expect.objectContaining({
              field: 'category',
              op: 'set',
              type: 'id',
              value: 'fc3825fd-b982-4b72-b768-5b30844cf832',
            }),
          ]),
          conditions: expect.arrayContaining([
            expect.objectContaining({
              field: 'payee',
              op: 'is',
              type: 'id',
              value: 'test-payee2',
            }),
          ]),
          conditionsOp: 'and',
          id: rule2.id,
          stage: 'pre',
        }),
      ]),
    );

    // update one rule
    const updatedRule = {
      ...rule,
      stage: 'post',
      conditionsOp: 'or',
    } satisfies RuleEntity;
    expect(await api.updateRule(updatedRule)).toEqual(updatedRule);

    expect(await api.getRules()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actions: expect.arrayContaining([
            expect.objectContaining({
              field: 'category',
              op: 'set',
              type: 'id',
              value: 'fc3825fd-b982-4b72-b768-5b30844cf832',
            }),
          ]),
          conditions: expect.arrayContaining([
            expect.objectContaining({
              field: 'payee',
              op: 'is',
              type: 'id',
              value: 'test-payee',
            }),
          ]),
          conditionsOp: 'or',
          id: rule.id,
          stage: 'post',
        }),
        expect.objectContaining({
          actions: expect.arrayContaining([
            expect.objectContaining({
              field: 'category',
              op: 'set',
              type: 'id',
              value: 'fc3825fd-b982-4b72-b768-5b30844cf832',
            }),
          ]),
          conditions: expect.arrayContaining([
            expect.objectContaining({
              field: 'payee',
              op: 'is',
              type: 'id',
              value: 'test-payee2',
            }),
          ]),
          conditionsOp: 'and',
          id: rule2.id,
          stage: 'pre',
        }),
      ]),
    );

    // delete rules
    await api.deleteRule(rules[1].id);
    expect(await api.getRules()).toHaveLength(1);

    await api.deleteRule(rules[0].id);
    expect(await api.getRules()).toHaveLength(0);
  });

  // apis: addTransactions, getTransactions, importTransactions, updateTransaction, deleteTransaction
  test('Transactions: successfully update transactions', async () => {
    const accountId = await api.createAccount({ name: 'test-account' }, 0);

    let newTransaction = [
      {
        account: accountId,
        date: '2023-11-03',
        imported_id: '11',
        amount: 100,
        notes: 'notes',
      },
      {
        account: accountId,
        date: '2023-11-03',
        imported_id: '12',
        amount: 100,
        notes: '',
      },
    ];

    const addResult = await api.addTransactions(accountId, newTransaction, {
      learnCategories: true,
      runTransfers: true,
    });
    expect(addResult).toBe('ok');

    expect(await api.getAccountBalance(accountId)).toEqual(200);
    expect(
      await api.getAccountBalance(accountId, new Date(2023, 10, 2)),
    ).toEqual(0);

    // confirm added transactions exist
    let transactions = await api.getTransactions(
      accountId,
      '2023-11-01',
      '2023-11-30',
    );
    expect(transactions).toEqual(
      expect.arrayContaining(
        newTransaction.map(trans => expect.objectContaining(trans)),
      ),
    );
    expect(transactions).toHaveLength(2);

    newTransaction = [
      {
        account: accountId,
        date: '2023-12-03',
        imported_id: '11',
        amount: 100,
        notes: 'notes',
      },
      {
        account: accountId,
        date: '2023-12-03',
        imported_id: '12',
        amount: 100,
        notes: 'notes',
      },
      {
        account: accountId,
        date: '2023-12-03',
        imported_id: '22',
        amount: 200,
        notes: '',
      },
    ];

    const reconciled = await api.importTransactions(accountId, newTransaction);

    // Expect it to reconcile and to have updated one of the previous transactions
    expect(reconciled.added).toHaveLength(1);
    expect(reconciled.updated).toHaveLength(1);

    // confirm imported transactions exist
    transactions = await api.getTransactions(
      accountId,
      '2023-12-01',
      '2023-12-31',
    );
    expect(transactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ imported_id: '22', amount: 200 }),
      ]),
    );
    expect(transactions).toHaveLength(1);

    // confirm imported transactions update perfomed
    transactions = await api.getTransactions(
      accountId,
      '2023-11-01',
      '2023-11-30',
    );
    expect(transactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ notes: 'notes', amount: 100 }),
      ]),
    );
    expect(transactions).toHaveLength(2);

    const idToUpdate = reconciled.added[0];
    const idToDelete = reconciled.updated[0];
    await api.updateTransaction(idToUpdate, { amount: 500 });
    await api.deleteTransaction(idToDelete);

    // confirm updates and deletions work
    transactions = await api.getTransactions(
      accountId,
      '2023-12-01',
      '2023-12-31',
    );
    expect(transactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: idToUpdate, amount: 500 }),
        expect.not.objectContaining({ id: idToDelete }),
      ]),
    );
    expect(transactions).toHaveLength(1);
  });

  test('transaction mutations finish before immediate reads and budget close', async () => {
    const accountId = await api.createAccount(
      { name: 'mutation-check' },
      100000,
    );
    const group = await api.createCategoryGroup({ name: 'Mutation checks' });
    const groceries = await api.createCategory({
      name: 'Groceries',
      group_id: group,
    });
    const software = await api.createCategory({
      name: 'Software',
      group_id: group,
    });
    await api.importTransactions(accountId, [
      {
        date: '2026-10-25',
        amount: -9900,
        imported_id: 'mutation-split',
        account: accountId,
        subtransactions: [
          {
            amount: -4000,
            category: groceries,
            notes: 'Groceries #Alex #Sam',
          },
          {
            amount: -5900,
            category: software,
            notes: 'Software #Alex #Jordan',
          },
        ],
      },
      {
        date: '2026-10-25',
        amount: -500,
        imported_id: 'mutation-delete',
        account: accountId,
      },
    ]);
    const before = await api.getTransactions(
      accountId,
      '2026-10-01',
      '2026-10-31',
    );
    const parent = before.find(
      transaction => transaction.imported_id === 'mutation-split',
    );
    const disposable = before.find(
      transaction => transaction.imported_id === 'mutation-delete',
    );
    assert(parent);
    assert(disposable);
    const child = parent.subtransactions?.find(
      transaction => transaction.amount === -4000,
    );
    assert(child);

    await api.updateTransaction(child.id, {
      notes: 'Verified edit #Alex #Sam',
    });
    const after = await api.getTransactions(
      accountId,
      '2026-10-01',
      '2026-10-31',
    );
    expect(
      after.find(transaction => transaction.id === parent.id)?.subtransactions,
    ).toEqual(
      parent.subtransactions?.map(transaction =>
        transaction.id === child.id
          ? { ...transaction, notes: 'Verified edit #Alex #Sam' }
          : transaction,
      ),
    );
    await api.deleteTransaction(disposable.id);
    expect(
      await api.getTransactions(accountId, '2026-10-01', '2026-10-31'),
    ).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: disposable.id })]),
    );
    expect(await api.getAccountBalance(accountId)).toBe(90100);

    await api.shutdown();
    await api.init({ dataDir: path.join(__dirname, '/mocks/budgets/') });
    await api.loadBudget(budgetName);
    const restored = await api.getTransactions(
      accountId,
      '2026-10-01',
      '2026-10-31',
    );
    expect(
      restored.find(transaction => transaction.id === parent.id)
        ?.subtransactions,
    ).toEqual(
      after.find(transaction => transaction.id === parent.id)?.subtransactions,
    );
    expect(restored.some(transaction => transaction.id === disposable.id)).toBe(
      false,
    );
    expect(await api.getAccountBalance(accountId)).toBe(90100);
  });

  test('Transactions: updating a split child keeps its other fields', async () => {
    const accountId = await api.createAccount({ name: 'test-account' }, 0);
    const groupId = await api.createCategoryGroup({ name: 'tests' });
    const categoryId = await api.createCategory({
      name: 'test-split',
      group_id: groupId,
    });

    await api.addTransactions(accountId, [
      {
        date: '2023-11-03',
        amount: 300,
        subtransactions: [
          { amount: 100, category: categoryId, notes: 'first' },
          { amount: 200, category: categoryId, notes: 'second' },
        ],
      },
    ]);

    let [parent] = await api.getTransactions(
      accountId,
      '2023-11-01',
      '2023-11-30',
    );
    const child = parent.subtransactions?.find(t => t.notes === 'first');
    if (!child) {
      throw new Error('split child not found');
    }

    await api.updateTransaction(child.id, { notes: 'updated' });

    [parent] = await api.getTransactions(accountId, '2023-11-01', '2023-11-30');
    expect(parent.subtransactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: child.id,
          notes: 'updated',
          amount: 100,
          category: categoryId,
        }),
        expect.objectContaining({
          notes: 'second',
          amount: 200,
          category: categoryId,
        }),
      ]),
    );
    expect(parent.amount).toBe(300);
  });

  // apis: mergeTransactions
  test('Transactions: successfully merge two transactions', async () => {
    const accountId = await api.createAccount({ name: 'test-account' }, 0);

    await api.addTransactions(accountId, [
      { date: '2023-11-03', amount: 100, notes: 'notes' },
      { date: '2023-11-03', amount: 100, imported_id: '1' },
    ]);

    const before = await api.getTransactions(
      accountId,
      '2023-11-01',
      '2023-11-30',
    );
    expect(before).toHaveLength(2);

    const keptId = await api.mergeTransactions([before[0].id, before[1].id]);

    const after = await api.getTransactions(
      accountId,
      '2023-11-01',
      '2023-11-30',
    );
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: keptId, notes: 'notes' });
  });

  test('Transactions: import notes are preserved when importing', async () => {
    const accountId = await api.createAccount({ name: 'test-account' }, 0);

    // Test with notes
    const transactionsWithNotes = [
      {
        date: '2023-11-03',
        imported_id: '11',
        amount: 100,
        notes: 'test note',
      },
    ];

    const addResultWithNotes = await api.addTransactions(
      accountId,
      transactionsWithNotes,
      {
        learnCategories: true,
        runTransfers: true,
      },
    );
    expect(addResultWithNotes).toBe('ok');

    let transactions = await api.getTransactions(
      accountId,
      '2023-11-01',
      '2023-11-30',
    );
    expect(transactions[0].notes).toBe('test note');

    // Clear transactions
    await api.deleteTransaction(transactions[0].id);

    // Test without notes
    const transactionsWithoutNotes = [
      { date: '2023-11-03', imported_id: '11', amount: 100 },
    ];

    const addResultWithoutNotes = await api.addTransactions(
      accountId,
      transactionsWithoutNotes,
      {
        learnCategories: true,
        runTransfers: true,
      },
    );
    expect(addResultWithoutNotes).toBe('ok');

    transactions = await api.getTransactions(
      accountId,
      '2023-11-01',
      '2023-11-30',
    );
    expect(transactions[0].notes).toBeNull();
  });

  test('Transactions: reimportDeleted=false prevents reimporting deleted transactions', async () => {
    const accountId = await api.createAccount({ name: 'test-account' }, 0);

    // Import a transaction
    const result1 = await api.importTransactions(accountId, [
      {
        date: '2023-11-03',
        imported_id: 'reimport-test-1',
        amount: 100,
        account: accountId,
      },
    ]);
    expect(result1.added).toHaveLength(1);

    // Delete the transaction
    await api.deleteTransaction(result1.added[0]);

    // Reimport the same transaction with reimportDeleted=false
    const result2 = await api.importTransactions(
      accountId,
      [
        {
          date: '2023-11-03',
          imported_id: 'reimport-test-1',
          amount: 100,
          account: accountId,
        },
      ],
      { reimportDeleted: false },
    );

    // Should match the deleted transaction and not create a new one
    expect(result2.added).toHaveLength(0);
    expect(result2.updated).toHaveLength(0);
  });

  test('Transactions: reimportDeleted=true reimports deleted transactions', async () => {
    const accountId = await api.createAccount({ name: 'test-account' }, 0);

    // Import a transaction
    const result1 = await api.importTransactions(accountId, [
      {
        date: '2023-11-03',
        imported_id: 'reimport-test-2',
        amount: 200,
        account: accountId,
      },
    ]);
    expect(result1.added).toHaveLength(1);

    // Delete the transaction
    await api.deleteTransaction(result1.added[0]);

    // Reimport the same transaction relying on reimportDeleted=true default
    const result2 = await api.importTransactions(accountId, [
      {
        date: '2023-11-03',
        imported_id: 'reimport-test-2',
        amount: 200,
        account: accountId,
      },
    ]);

    // Should create a new transaction since deleted ones are ignored
    expect(result2.added).toHaveLength(1);
  });
});

//apis: createSchedule, getSchedules, updateSchedule, deleteSchedule
test('Schedules: successfully complete schedules operations', async () => {
  await api.loadBudget(budgetName);
  //test a schedule with a recuring configuration
  const ScheduleId1 = await api.createSchedule({
    name: 'test-schedule 1',
    posts_transaction: true,
    //    amount: -5000,
    amountOp: 'is',
    date: {
      frequency: 'monthly',
      interval: 1,
      start: '2025-06-13',
      patterns: [],
      skipWeekend: false,
      weekendSolveMode: 'after',
      endMode: 'never',
    },
  });
  //test the creation of non recurring schedule
  const ScheduleId2 = await api.createSchedule({
    name: 'test-schedule 2',
    posts_transaction: false,
    amount: 4000,
    amountOp: 'is',
    date: '2025-06-13',
  });
  let schedules = await api.getSchedules();

  // Schedules successfully created
  expect(schedules).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: 'test-schedule 1',
        posts_transaction: true,
        //       amount: -5000,
        amountOp: 'is',
        date: {
          frequency: 'monthly',
          interval: 1,
          start: '2025-06-13',
          patterns: [],
          skipWeekend: false,
          weekendSolveMode: 'after',
          endMode: 'never',
        },
      }),
      expect.objectContaining({
        name: 'test-schedule 2',
        posts_transaction: false,
        amount: 4000,
        amountOp: 'is',
        date: '2025-06-13',
      }),
    ]),
  );
  //check getIDByName works on schedules
  expect(await api.getIDByName('schedules', 'test-schedule 1')).toEqual(
    ScheduleId1,
  );
  expect(await api.getIDByName('schedules', 'test-schedule 2')).toEqual(
    ScheduleId2,
  );

  //check getIDByName works on accounts
  const schedAccountId1 = await api.createAccount(
    { name: 'sched-test-account1', offbudget: true },
    1000,
  );

  expect(await api.getIDByName('accounts', 'sched-test-account1')).toEqual(
    schedAccountId1,
  );

  //check getIDByName works on payees
  const schedPayeeId1 = await api.createPayee({ name: 'sched-test-payee1' });

  expect(await api.getIDByName('payees', 'sched-test-payee1')).toEqual(
    schedPayeeId1,
  );
  await api.updateSchedule(ScheduleId1, {
    amount: -10000,
    account: schedAccountId1,
  });
  await api.deleteSchedule(ScheduleId2);

  // schedules successfully updated, and one of them deleted
  await api.updateSchedule(ScheduleId1, {
    amount: -10000,
    account: schedAccountId1,
    payee: schedPayeeId1,
  });
  await api.deleteSchedule(ScheduleId2);

  schedules = await api.getSchedules();
  expect(schedules).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: ScheduleId1,
        posts_transaction: true,
        amount: -10000,
        account: schedAccountId1,
        payee: schedPayeeId1,
        amountOp: 'is',
        date: {
          frequency: 'monthly',
          interval: 1,
          start: '2025-06-13',
          patterns: [],
          skipWeekend: false,
          weekendSolveMode: 'after',
          endMode: 'never',
        },
      }),
      expect.not.objectContaining({ id: ScheduleId2 }),
    ]),
  );
});

describe('API schedules: getScheduleDates', () => {
  beforeEach(async () => {
    await api.loadBudget(budgetName);
  });

  // apis: createSchedule, getSchedules, getScheduleDates
  test('expands the date of a stored schedule', async () => {
    const id = await api.createSchedule({
      name: 'rent',
      amount: -120000,
      amountOp: 'is',
      posts_transaction: false,
      date: {
        frequency: 'monthly',
        start: '2024-06-01',
        skipWeekend: true,
        weekendSolveMode: 'after',
        endMode: 'never',
      },
    });
    const [schedule] = (await api.getSchedules()).filter(s => s.id === id);

    expect(
      await api.getScheduleDates(schedule.date, {
        start: '2024-06-01',
        end: '2024-09-30',
      }),
    ).toEqual(['2024-06-03', '2024-07-01', '2024-08-01', '2024-09-02']);
  });

  // apis: createSchedule, getSchedules, getScheduleDates
  test('starts at the next date the app shows and never repeats a date', async () => {
    // Tests run with today pinned to Sunday 2017-01-01. The occurrences on
    // Saturday 31 December and Sunday 1 January both move to Monday 2
    // January, which must be listed once and match the stored next_date.
    const id = await api.createSchedule({
      name: 'daily weekdays',
      amount: -500,
      amountOp: 'is',
      posts_transaction: false,
      date: {
        frequency: 'daily',
        start: '2016-12-31',
        skipWeekend: true,
        weekendSolveMode: 'after',
        endMode: 'never',
      },
    });
    const [schedule] = (await api.getSchedules()).filter(s => s.id === id);

    const dates = await api.getScheduleDates(schedule.date, { count: 3 });
    expect(dates[0]).toEqual(schedule.next_date);
    expect(dates).toEqual(['2017-01-02', '2017-01-03', '2017-01-04']);
  });

  // apis: getScheduleDates
  test('expands a single date', async () => {
    expect(
      await api.getScheduleDates('2024-06-13', {
        start: '2024-06-01',
        end: '2024-06-30',
      }),
    ).toEqual(['2024-06-13']);
  });

  // apis: getScheduleDates
  test('starts from today when no start is given', async () => {
    // Tests run with today pinned to 2017-01-01.
    expect(
      await api.getScheduleDates(
        { frequency: 'yearly', start: '2016-03-01' },
        { count: 1 },
      ),
    ).toEqual(['2017-03-01']);
  });

  // apis: getScheduleDates
  test('rejects invalid requests', async () => {
    const daily = { frequency: 'daily', start: '2024-01-01' } as const;

    await expect(
      api.getScheduleDates(daily, { start: '2024-13-01', count: 1 }),
    ).rejects.toThrow('Invalid start date');
    await expect(
      api.getScheduleDates(daily, { start: '2024-02-01', end: '2024-01-01' }),
    ).rejects.toThrow('is before start');
    await expect(
      api.getScheduleDates(daily, { start: '2024-01-01', count: -1 }),
    ).rejects.toThrow('count must be a non-negative integer');
    await expect(
      api.getScheduleDates(daily, { start: '2024-01-01' }),
    ).rejects.toThrow('needs an `end` date or a `count`');
    await expect(
      api.getScheduleDates(
        { ...daily, endMode: 'after_n_occurrences', endOccurrences: 0 },
        { start: '2024-01-01' },
      ),
    ).rejects.toThrow('endOccurrences must be a positive integer');
    await expect(
      api.getScheduleDates(
        { ...daily, endMode: 'on_date', endDate: 'soon' },
        { start: '2024-01-01' },
      ),
    ).rejects.toThrow('Invalid recurrence end date');
    await expect(
      api.getScheduleDates('06/13/2024', { start: '2024-01-01' }),
    ).rejects.toThrow('Invalid schedule date');
  });
});

// apis: getPreferences
test('Preferences: successfully read synced preferences', async () => {
  await api.loadBudget(budgetName);

  await api.internal?.send('preferences/save', {
    id: 'numberFormat',
    value: '1.234,56',
  });
  await api.internal?.send('preferences/save', {
    id: 'hideFraction',
    value: 'true',
  });

  const preferences = await api.getPreferences();
  expect(preferences).toMatchObject({
    numberFormat: '1.234,56',
    hideFraction: 'true',
  });
});

describe('API preferences: setPreference', () => {
  beforeEach(async () => {
    await api.loadBudget(budgetName);
  });

  // apis: setPreference
  test('successfully sets a single preference', async () => {
    await api.setPreference('numberFormat', '1,234.5');

    const preferences = await api.getPreferences();
    expect(preferences.numberFormat).toBe('1,234.5');
  });

  // apis: setPreference
  test('can set multiple preferences', async () => {
    await api.setPreference('numberFormat', '1,234.5');
    await api.setPreference('hideFraction', 'true');
    await api.setPreference('defaultCurrencyCode', 'USD');

    const preferences = await api.getPreferences();
    expect(preferences).toMatchObject({
      numberFormat: '1,234.5',
      hideFraction: 'true',
      defaultCurrencyCode: 'USD',
    });
  });

  // apis: setPreference
  test('can set feature flag preferences', async () => {
    await api.setPreference('flags.newSidebarUI', 'true');

    const preferences = await api.getPreferences();
    expect(preferences['flags.newSidebarUI']).toBe('true');
  });

  // apis: setPreference
  test('can set account-specific preferences', async () => {
    const accountId = 'test-account-123';
    await api.setPreference(
      `show-account-${accountId}-net-worth-chart`,
      'false',
    );

    const preferences = await api.getPreferences();
    expect(preferences[`show-account-${accountId}-net-worth-chart`]).toBe(
      'false',
    );
  });

  // apis: setPreference
  test('can set CSV import preferences', async () => {
    await api.setPreference(
      `csv-mappings-${budgetName}`,
      'col1:name,col2:amount',
    );

    const preferences = await api.getPreferences();
    expect(preferences[`csv-mappings-${budgetName}`]).toBe(
      'col1:name,col2:amount',
    );
  });
});

describe('API paycheck schedules', () => {
  // Names the method a script can follow (ADR 2)
  const MANAGED =
    'This schedule is managed by paycheck "Acme". Edit the paycheck in the app, or with updatePaycheck(';

  const paychecks = () => api.getPaychecks();

  // The "Acme" paycheck, made by the app, with Checking and Savings deposits
  async function createAcme() {
    await api.loadBudget(budgetName);
    const checking = await api.createAccount({ name: 'Checking' }, 0);
    const savings = await api.createAccount({ name: 'Savings' }, 0);
    const income = (await api.getCategories()).find(
      c => 'is_income' in c && c.is_income && 'group_id' in c,
    );
    const id = await api.createPaycheck({
      name: 'Acme',
      newClearingAccountName: 'Acme Paycheck',
      definition: {
        payee: null,
        clearingAccount: '',
        date: { start: '2026-11-01', frequency: 'monthly' },
        weekendSolveMode: 'before',
        grossAmount: 300000,
        incomeCategory: income?.id ?? null,
        deductions: [],
        deposits: [
          { id: 'savings', account: savings, kind: 'percent', value: 10 },
          { id: 'checking', account: checking, kind: 'remainder', value: 0 },
        ],
      },
    });
    const { definition } = (await paychecks()).find(p => p.id === id)!;
    const deposit = (account: string) =>
      definition.deposits.find(d => d.account === account)!.schedule!;
    return {
      id,
      pay: definition.paySchedule!,
      checking: deposit(checking),
      savings: deposit(savings),
    };
  }

  const schedule = async (id: string) =>
    (await api.getSchedules()).find(s => s.id === id);

  test("A script edits Acme's Checking deposit schedule", async () => {
    const { checking } = await createAcme();
    const before = await schedule(checking);

    await expect(
      api.updateSchedule(checking, { amount: 12345, name: 'Renamed' }),
    ).rejects.toThrow(MANAGED);

    expect(await schedule(checking)).toEqual(before);
  });

  test('The error names the paycheck id to pass to updatePaycheck', async () => {
    const { id, checking } = await createAcme();

    await expect(api.updateSchedule(checking, { amount: 1 })).rejects.toThrow(
      `updatePaycheck("${id}", ...)`,
    );
  });

  test("A script deletes Acme's pay schedule", async () => {
    const { pay } = await createAcme();
    const { rule } = (await schedule(pay))!;

    await expect(api.deleteSchedule(pay)).rejects.toThrow(MANAGED);

    expect(await schedule(pay)).toBeDefined();
    expect((await api.getRules()).some(r => r.id === rule)).toBe(true);
  });

  test("A script edits the rule behind Acme's pay schedule", async () => {
    const { pay } = await createAcme();
    const { rule: ruleId } = (await schedule(pay))!;
    const rule = (await api.getRules()).find(r => r.id === ruleId)!;

    await expect(
      api.updateRule({
        ...rule,
        conditions: rule.conditions.map(c =>
          c.field === 'amount' ? { ...c, value: 1 } : c,
        ),
      } as RuleEntity),
    ).rejects.toThrow(MANAGED);

    expect((await api.getRules()).find(r => r.id === ruleId)).toEqual(rule);
  });

  test("A script deletes the rule behind Acme's pay schedule", async () => {
    const { pay } = await createAcme();
    const rule = (await schedule(pay))!.rule!;

    // Existing behaviour for any schedule's rule: nothing is deleted
    await expect(api.deleteRule(rule)).resolves.toBe(false);

    expect((await api.getRules()).some(r => r.id === rule)).toBe(true);
    expect(await schedule(pay)).toBeDefined();
  });

  test('A script edits and deletes the Rent schedule', async () => {
    await createAcme();
    const rent = await api.createSchedule({
      name: 'Rent',
      posts_transaction: false,
      amount: -150000,
      amountOp: 'is',
      date: '2026-12-01',
    });

    await api.updateSchedule(rent, { amount: -160000 });
    expect((await schedule(rent))?.amount).toBe(-160000);
    await api.deleteSchedule(rent);
    expect(await schedule(rent)).toBeUndefined();
  });

  test("The app still manages Acme's schedules", async () => {
    const { id, pay, checking, savings } = await createAcme();
    await expect(api.updateSchedule(checking, { amount: 1 })).rejects.toThrow(
      MANAGED,
    );
    const { definition } = (await paychecks()).find(p => p.id === id)!;

    // A raise updates the deposit amounts
    await api.updatePaycheck(id, {
      name: 'Acme',
      definition: { ...definition, grossAmount: 320000 },
    });
    expect((await schedule(savings))?.amount).toBe(32000);

    // Skipping advances the pay schedule
    const nextPay = (await schedule(pay))?.next_date;
    await api.skipNextPaycheck(id);
    expect((await schedule(pay))?.next_date).not.toBe(nextPay);

    // Deleting removes every schedule
    await api.deletePaycheck(id);
    for (const s of [pay, checking, savings]) {
      expect(await schedule(s)).toBeUndefined();
    }
  });
});

describe('API fork handlers', () => {
  test('A deleted transaction is brought back by undeleteRows', async () => {
    await api.loadBudget(budgetName);
    const account = await api.createAccount({ name: 'Checking' }, 0);
    await api.addTransactions(account, [
      { date: '2026-01-05', amount: -1200, notes: 'rent' },
    ]);
    const [t] = await api.getTransactions(account, '2026-01-01', '2026-01-31');
    const prefs = (await api.internal?.send('load-prefs')) as {
      id: string;
      groupId?: string;
    };
    const budget_id = prefs.groupId ?? prefs.id;

    await api.deleteTransaction(t.id);
    expect(
      await api.getTransactions(account, '2026-01-01', '2026-01-31'),
    ).toEqual([]);
    await expect(
      api.undeleteRows({
        budget_id: 'other',
        rows: [{ table: 'transactions', id: t.id }],
      }),
    ).rejects.toThrow();
    const checked = await api.undeleteRows({
      budget_id,
      check: true,
      rows: [{ table: 'transactions', id: t.id }],
    });
    expect(checked).toMatchObject({ check: true, rows: [{ deleted: true }] });

    await api.undeleteRows({
      budget_id,
      rows: [{ table: 'transactions', id: t.id }],
    });
    expect(
      await api.getTransactions(account, '2026-01-01', '2026-01-31'),
    ).toMatchObject([{ id: t.id, amount: -1200, notes: 'rent' }]);
  });

  test('Business calendars are created, read, updated and deleted', async () => {
    await api.loadBudget(budgetName);

    const id = await api.createBusinessCalendar({ name: 'Bank' });
    expect(await api.getBusinessCalendars()).toEqual([
      {
        id,
        name: 'Bank',
        nonWorkingDays: [0, 6],
        holidays: [],
        exceptions: [],
      },
    ]);

    await api.updateBusinessCalendar(id, {
      name: 'Credit union',
      nonWorkingDays: [0],
    });
    expect((await api.getBusinessCalendars())[0]).toMatchObject({
      name: 'Credit union',
      nonWorkingDays: [0],
    });

    await api.deleteBusinessCalendar(id);
    expect(await api.getBusinessCalendars()).toEqual([]);
  });

  test('A business calendar needs valid fields', async () => {
    await api.loadBudget(budgetName);

    await expect(
      api.createBusinessCalendar({
        name: 'Bank',
        nonWorkingDays: [9 as never],
      }),
    ).rejects.toThrow();
    expect(await api.getBusinessCalendars()).toEqual([]);
  });

  test('An account takes a business calendar and days early', async () => {
    await api.loadBudget(budgetName);
    const calendar = await api.createBusinessCalendar({ name: 'Bank' });
    const account = await api.createAccount({ name: 'Checking' }, 0);

    await api.setAccountBusinessDays(account, {
      businessCalendarId: calendar,
      depositDaysEarly: 2,
    });

    expect((await api.getAccounts()).find(a => a.id === account)).toMatchObject(
      { business_calendar_id: calendar, deposit_days_early: 2 },
    );
    await expect(
      api.setAccountBusinessDays(account, {
        businessCalendarId: null,
        depositDaysEarly: -1,
      }),
    ).rejects.toThrow('Days early must be a whole number');
  });

  test('A paycheck reports its year to date and clearing status', async () => {
    await api.loadBudget(budgetName);
    const checking = await api.createAccount({ name: 'Checking' }, 0);
    const id = await api.createPaycheck({
      name: 'Acme',
      newClearingAccountName: 'Acme Paycheck',
      definition: {
        payee: null,
        clearingAccount: '',
        date: { start: '2026-11-01', frequency: 'monthly' },
        weekendSolveMode: 'before',
        grossAmount: 300000,
        incomeCategory: null,
        deductions: [],
        deposits: [
          { id: 'checking', account: checking, kind: 'remainder', value: 0 },
        ],
      },
    });

    const year = new Date().getFullYear();
    expect((await api.getPaycheckYearToDate(id)).map(t => t.year)).toEqual([
      year,
      year - 1,
    ]);
    expect(await api.getPaychecksClearingStatus()).toEqual([
      expect.objectContaining({ paycheck: id }),
    ]);
  });

  test('Categories are moved and their usage is read', async () => {
    await api.loadBudget(budgetName);
    const group = await api.createCategoryGroup({ name: 'X' });
    const other = await api.createCategoryGroup({ name: 'Y' });
    const a = await api.createCategory({ name: 'A', group_id: group } as never);
    const b = await api.createCategory({ name: 'B', group_id: group } as never);
    const c = await api.createCategory({
      name: 'C',
      group_id: other,
    } as never);
    const order = async (id: string) =>
      (await api.getCategoryGroups())
        .find(g => g.id === id)
        ?.categories?.map(x => x.name);

    await api.moveCategory(b, group, a);
    expect(await order(group)).toEqual(['B', 'A']);
    await api.moveCategory(c, group, null);
    expect(await order(group)).toEqual(['B', 'A', 'C']);
    expect(await order(other)).toEqual([]);

    await api.moveCategoryGroup(other, group);
    const ids = (await api.getCategoryGroups()).map(g => g.id);
    expect(ids.indexOf(other)).toBe(ids.indexOf(group) - 1);

    expect(await api.getCategoryUsage(a)).toEqual({
      transactions: 0,
      months: [],
    });
    const account = await api.createAccount({ name: 'Checking' }, 0);
    await api.addTransactions(account, [
      { date: '2017-01-05', amount: -100, category: a },
      { date: '2017-01-06', amount: -100, category: a },
      { date: '2017-01-07', amount: -100, category: a },
    ]);
    await api.setBudgetAmount('2017-01', a, 5000);
    await api.setBudgetAmount('2017-02', a, 6000);
    expect(await api.getCategoryUsage(a)).toEqual({
      transactions: 3,
      months: ['2017-01', '2017-02'],
    });
  });

  // The plan lists the cells the app's own action then changes, and writes nothing
  describe.each(['envelope', 'tracking'])(
    'Copy last month and set to average (%s)',
    budgetType => {
      async function budgeted() {
        const out = new Map<string, number>();
        for (const m of await api.getBudgetMonths()) {
          const { categoryGroups } = await api.getBudgetMonth(m);
          for (const c of categoryGroups.flatMap(g => g.categories ?? [])) {
            out.set(`${String(c.id)}:${m}`, Number(c.budgeted ?? 0));
          }
        }
        return out;
      }

      /** The cells that differ between two snapshots, the plan's shape. */
      function diff(before: Map<string, number>, after: Map<string, number>) {
        return [...after]
          .filter(([key, value]) => value !== (before.get(key) ?? 0))
          .map(([key, value]) => {
            const [categoryId, month] = key.split(':');
            return {
              categoryId,
              month,
              before: before.get(key) ?? 0,
              after: value,
            };
          });
      }

      const byCell = (
        a: { categoryId: string; month: string },
        b: { categoryId: string; month: string },
      ) =>
        `${a.categoryId}:${a.month}`.localeCompare(
          `${b.categoryId}:${b.month}`,
        );

      async function fixture() {
        await api.loadBudget(budgetName);
        await api.internal!.send('preferences/save', {
          id: 'budgetType',
          value: budgetType,
        });
        const months = await api.getBudgetMonths();
        const target = months[months.length - 1];
        const prior = months.slice(-13, -1);
        const group = await api.createCategoryGroup({ name: 'X' });
        const hiddenGroup = await api.createCategoryGroup({ name: 'H' });
        const income = (await api.getCategoryGroups()).find(g => g.is_income)!;
        const make = (name: string, group_id: string, is_income = false) =>
          api.createCategory({ name, group_id, is_income } as never);
        const a = await make('A', group);
        const b = await make('B', group);
        const hidden = await make('Hid', hiddenGroup);
        const pay = await make('Pay', income.id, true);
        await api.updateCategoryGroup(hiddenGroup, { hidden: true });
        const account = await api.createAccount({ name: 'Checking' }, 0);
        await api.addTransactions(
          account,
          prior.flatMap((m, i) => [
            { date: `${m}-05`, amount: -(i + 1) * 1000, category: a },
            { date: `${m}-06`, amount: -(i % 3) * 100, category: b },
            { date: `${m}-07`, amount: (i + 1) * 5000, category: pay },
            { date: `${m}-08`, amount: -700, category: hidden },
          ]),
        );
        const last = prior[prior.length - 1];
        for (const [c, v] of [
          [a, 4000],
          [b, 700],
          [hidden, 123],
          [pay, 9000],
        ] as const) {
          await api.setBudgetAmount(last, c, v);
        }
        await api.setBudgetAmount(target, a, 4000);
        await api.setBudgetAmount(target, b, 5);
        return { target, last, a, b, hidden, pay };
      }

      test('Copy: the plan writes nothing and equals the action', async () => {
        const { target, a, b, hidden, pay } = await fixture();
        const before = await budgeted();

        const plan = await api.planCopyBudgetMonth(target);
        expect(await budgeted()).toEqual(before);

        await api.copyBudgetMonth(target);
        expect([...plan].sort(byCell)).toEqual(
          diff(before, await budgeted()).sort(byCell),
        );
        const ids = plan.map(c => c.categoryId);
        // A already holds its copied value; hidden categories are skipped; income only in tracking
        expect(ids).not.toContain(a);
        expect(ids).not.toContain(hidden);
        expect(ids).toContain(b);
        expect(ids.includes(pay)).toBe(budgetType === 'tracking');
        expect(plan.find(c => c.categoryId === b)).toEqual({
          categoryId: b,
          month: target,
          before: 5,
          after: 700,
        });
      });

      test.each([3, 6, 12] as const)(
        'Average of %i months: the plan equals the action',
        async months => {
          const { target, a, b, hidden, pay } = await fixture();
          // Distinct current values so every averaged cell differs
          for (const c of [a, b, pay]) await api.setBudgetAmount(target, c, 1);
          const before = await budgeted();

          const plan = await api.planBudgetToAverage(target, months);
          expect(await budgeted()).toEqual(before);

          await api.setBudgetToAverage(target, months);
          expect([...plan].sort(byCell)).toEqual(
            diff(before, await budgeted()).sort(byCell),
          );
          const ids = plan.map(c => c.categoryId);
          expect(ids).toContain(a);
          expect(ids).not.toContain(hidden);
          expect(ids.includes(pay)).toBe(budgetType === 'tracking');
          // Expenses become positive budgets, from negative spending
          expect(plan.find(c => c.categoryId === a)!.after).toBeGreaterThan(0);
        },
      );

      test('Bad input is the handler error', async () => {
        const { target } = await fixture();
        await expect(api.planCopyBudgetMonth('soon')).rejects.toThrow(
          'Invalid month format',
        );
        await expect(api.copyBudgetMonth('2999-01')).rejects.toThrow(
          'No budget exists for month',
        );
        await expect(
          api.planBudgetToAverage(target, 5 as never),
        ).rejects.toThrow('3, 6 or 12');
        await expect(
          api.setBudgetToAverage(target, 4 as never),
        ).rejects.toThrow('3, 6 or 12');
      });
    },
  );

  // The plan lists what the app's own apply and overwrite then write, and writes nothing
  describe.each(['envelope', 'tracking'])(
    'Budget templates (%s)',
    budgetType => {
      async function fixture() {
        await api.loadBudget(budgetName);
        await api.internal!.send('preferences/save', {
          id: 'budgetType',
          value: budgetType,
        });
        const months = await api.getBudgetMonths();
        const target = months[months.length - 1];
        const group = await api.createCategoryGroup({ name: 'X' });
        const income = (await api.getCategoryGroups()).find(g => g.is_income)!;
        const make = (name: string, group_id: string, is_income = false) =>
          api.createCategory({ name, group_id, is_income } as never);
        const a = await make('A', group);
        const b = await make('B', group);
        const d = await make('D', group);
        const orphan = await make('Orphan', group);
        const pay = await make('Pay', income.id, true);
        const account = await api.createAccount({ name: 'Checking' }, 0);
        await api.addTransactions(account, [
          { date: `${target}-01`, amount: 100000, category: pay },
        ]);
        await api.updateNote(a, '#template 100');
        await api.updateNote(b, '#goal 500');
        await api.updateNote(d, '#template 80');
        await api.updateNote(orphan, '#template 10');
        // The orphan holds a goal from an earlier run; its note is then removed
        await api.internal!.send('budget/overwrite-goal-template', {
          month: target,
        });
        await api.updateNote(orphan, '');
        await api.updateNote(b, '#goal 700');
        await api.setBudgetAmount(target, a, 0);
        await api.setBudgetAmount(target, d, 30);
        return { target, a, b, d, orphan };
      }

      type Snapshot = Awaited<ReturnType<typeof state>>;

      async function state(month: string) {
        const table =
          budgetType === 'tracking' ? 'reflect_budgets' : 'zero_budgets';
        const { data } = (await api.runQuery(
          api
            .q(table)
            .filter({ month: Number(month.replace('-', '')) })
            .select(['category', 'amount', 'goal', 'long_goal']),
        )) as { data: Array<Record<string, number | string | null>> };
        const { data: defs } = (await api.runQuery(
          api.q('categories').select(['id', 'goal_def']),
        )) as { data: Array<{ id: string; goal_def: string | null }> };
        return {
          cells: new Map(
            (data as Array<Record<string, number | string | null>>).map(r => [
              String(r.category),
              {
                budgeted: Number(r.amount ?? 0),
                goal: (r.goal as number | null) ?? null,
                longGoal: (r.long_goal as number | null) ?? null,
              },
            ]),
          ),
          defs: new Map(
            (defs as Array<{ id: string; goal_def: string | null }>).map(r => [
              r.id,
              r.goal_def ?? null,
            ]),
          ),
        };
      }

      /** What the plan must say the action changed, read from two snapshots. */
      function expected(before: Snapshot, after: Snapshot) {
        const empty = { budgeted: 0, goal: null, longGoal: null };
        const cells = [...after.cells].flatMap(([id, now]) => {
          const was = before.cells.get(id) ?? empty;
          return now.budgeted === was.budgeted &&
            now.goal === was.goal &&
            now.longGoal === was.longGoal
            ? []
            : [
                {
                  categoryId: id,
                  before: was.budgeted,
                  after: now.budgeted,
                  goalBefore: was.goal,
                  goalAfter: now.goal,
                  longGoalBefore: was.longGoal,
                  longGoalAfter: now.longGoal,
                },
              ];
        });
        const store = [...after.defs].flatMap(([id, def]) =>
          def === before.defs.get(id) ? [] : [{ categoryId: id }],
        );
        return { cells, store };
      }
      const byCategory = (
        a: { categoryId: string },
        b: { categoryId: string },
      ) => a.categoryId.localeCompare(b.categoryId);

      test.each([false, true])(
        'The plan writes nothing and equals the app (overwrite %s)',
        async overwrite => {
          const { target, a, b, d, orphan } = await fixture();
          const before = await state(target);

          const plan = await api.planBudgetTemplates(target, { overwrite });
          expect(await state(target)).toEqual(before);

          await api.applyBudgetTemplates(target, { overwrite });
          const want = expected(before, await state(target));
          expect(
            plan.cells
              .map(({ month: _month, ...cell }) => cell)
              .sort(byCategory),
          ).toEqual(want.cells.sort(byCategory));
          expect(
            plan.store
              .map(s => ({ categoryId: s.categoryId }))
              .sort(byCategory),
          ).toEqual(want.store.sort(byCategory));

          const ids = plan.cells.map(c => c.categoryId);
          // A is unbudgeted so it runs; D is budgeted so only an overwrite runs it
          expect(ids).toContain(a);
          expect(ids).toContain(b);
          expect(ids.includes(d)).toBe(overwrite);
          // The orphan's goal is reset whichever way
          expect(ids).toContain(orphan);
          expect(plan.cells.find(c => c.categoryId === b)).toMatchObject({
            goalAfter: 70000,
          });
          expect(plan.errors).toEqual([]);
        },
      );

      test('Only the listed categories are overwritten', async () => {
        const { target, a, d } = await fixture();
        const before = await state(target);
        const plan = await api.planBudgetTemplates(target, {
          categoryIds: [d],
        });
        expect(await state(target)).toEqual(before);
        await api.applyBudgetTemplates(target, { categoryIds: [d] });
        const after = await state(target);
        expect(plan.cells.map(c => c.categoryId)).toEqual([d]);
        expect(after.cells.get(d)!.budgeted).toBe(plan.cells[0].after);
        expect(after.cells.get(a)).toEqual(before.cells.get(a));
      });

      test('A template that does not parse is an error in the plan', async () => {
        const { target, a } = await fixture();
        await api.updateNote(a, '#template schedule nosuch');
        const plan = await api.planBudgetTemplates(target, {});
        expect(plan.cells).toEqual([]);
        expect(plan.errors.join(' ')).toContain('A');
      });
    },
  );
  test("A split's parent and children update together", async () => {
    await api.loadBudget(budgetName);
    const account = await api.createAccount({ name: 'Checking' }, 0);
    await api.addTransactions(account, [
      {
        date: '2026-11-01',
        amount: 200000,
        subtransactions: [{ amount: 150000 }, { amount: 50000 }],
      },
    ]);
    const [parent] = await api.getTransactions(
      account,
      '2026-11-01',
      '2026-11-01',
    );
    const [first, second] = parent.subtransactions ?? [];

    await api.updateTransactions([
      { id: parent.id, fields: { amount: 210000 } },
      { id: first.id, fields: { amount: 160000 } },
    ]);

    const [after] = await api.getTransactions(
      account,
      '2026-11-01',
      '2026-11-01',
    );
    expect(after.amount).toBe(210000);
    expect(after.subtransactions?.map(t => [t.id, t.amount])).toEqual([
      [first.id, 160000],
      [second.id, 50000],
    ]);
  });

  test('An off-budget account is previewed and moved on budget', async () => {
    await api.loadBudget(budgetName);
    const account = await api.createAccount(
      { name: 'Brokerage', offbudget: true },
      10000,
    );

    const preview = await api.previewMoveAccountOnBudget(account, '2026-01-01');
    expect(preview.startingBalance).toBe(10000);
    expect(
      (await api.getAccounts()).find(a => a.id === account)?.offbudget,
    ).toBe(true);

    await api.moveAccountOnBudget(account, '2026-01-01');
    expect(
      (await api.getAccounts()).find(a => a.id === account)?.offbudget,
    ).toBe(false);
    await expect(
      api.moveAccountOnBudget(account, '2026-01-01'),
    ).rejects.toThrow('already on budget');
    await expect(
      api.previewMoveAccountOnBudget(account, 'soon'),
    ).rejects.toThrow('Invalid start date');
  });
});

// The handlers the fork registers beyond upstream's, and the method for each.
// shortcut: a fixed list, so a new fork handler must be added here; sc-1570's
// coverage manifest finds new handlers by scanning.
const FORK_HANDLER_METHODS = {
  'transaction-attachment-add': 'addTransactionAttachment',
  'paychecks-get': 'getPaychecks',
  'paycheck-create': 'createPaycheck',
  'paycheck-update': 'updatePaycheck',
  'paycheck-delete': 'deletePaycheck',
  'paycheck-skip-next': 'skipNextPaycheck',
  'paycheck-year-to-date': 'getPaycheckYearToDate',
  'paychecks-clearing-status': 'getPaychecksClearingStatus',
  'account-set-business-days': 'setAccountBusinessDays',
  'account-move-on-budget-preview': 'previewMoveAccountOnBudget',
  'account-move-on-budget': 'moveAccountOnBudget',
  'business-calendars-get': 'getBusinessCalendars',
  'business-calendar-create': 'createBusinessCalendar',
  'business-calendar-update': 'updateBusinessCalendar',
  'business-calendar-delete': 'deleteBusinessCalendar',
  'api/category-move': 'moveCategory',
  'api/category-group-move': 'moveCategoryGroup',
  'api/category-usage-get': 'getCategoryUsage',
  'api/transactions-update': 'updateTransactions',
  'api/budget-copy-month-plan': 'planCopyBudgetMonth',
  'api/budget-copy-month': 'copyBudgetMonth',
  'api/budget-average-plan': 'planBudgetToAverage',
  'api/budget-average': 'setBudgetToAverage',
  'api/account-statement-balance-get': 'getAccountStatementBalance',
  'api/account-statement-balance-consume': 'consumeAccountStatementBalance',
  'api/undelete-rows': 'undeleteRows',
} as const;

describe('Statement balance record methods', () => {
  test('The API reads and consumes a record and exports no saver', () => {
    const names = Object.keys(api).filter(n => /statementbalance/i.test(n));
    expect(names.sort()).toEqual([
      'consumeAccountStatementBalance',
      'getAccountStatementBalance',
    ]);
  });
});

describe('API fork handler coverage', () => {
  test('A handler without a method', async () => {
    const source = await fs.readFile(
      path.join(__dirname, 'methods.ts'),
      'utf8',
    );
    const missing = Object.entries(FORK_HANDLER_METHODS)
      .filter(
        ([handler, method]) =>
          typeof (api as Record<string, unknown>)[method] !== 'function' ||
          !source.includes(`send('${handler}'`),
      )
      .map(([handler]) => handler);

    expect(missing).toEqual([]);
  });
});
