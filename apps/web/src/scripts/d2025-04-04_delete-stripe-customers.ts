import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import Stripe from 'stripe';
import fs from 'fs';
import path from 'path';

// Initialize Stripe client
const client = new Stripe(getEnvVariable('STRIPE_SECRET_KEY'));

interface ProcessResults {
  success: number;
  failed: number;
}

async function deleteCustomers() {
  console.log('Starting customer deletion process...');
  let processedCustomers = 0;

  const results: ProcessResults = {
    success: 0,
    failed: 0,
  };

  let hasMore = true;
  let startingAfter: string | undefined;

  while (hasMore) {
    const customers = await client.customers.list({
      limit: 100,
      starting_after: startingAfter,
    });

    for (let i = 0; i < customers.data.length; i++) {
      processedCustomers++;

      // Log progress every 100 customers
      if (processedCustomers % 100 === 0) {
        console.log(`Processed ${processedCustomers} customers so far...`);
      }
    }

    hasMore = customers.has_more;
    startingAfter = customers.data[customers.data.length - 1]?.id;
  }

  // Print summary
  console.log('\n=== SUMMARY ===');
  console.log(`Total customers processed: ${processedCustomers}`);
  console.log(`Successfully deleted: ${results.success}`);
  console.log(`Failed to delete: ${results.failed}`);

  // Write detailed results to a log file
  const logFilePath = path.join(process.cwd(), 'stripe-customer-deletion-results.json');
  fs.writeFileSync(logFilePath, JSON.stringify(results, null, 2));
  console.log(`\nDetailed results written to: ${logFilePath}`);

  return results;
}

// Run the deletion process
deleteCustomers().catch(error => {
  console.error('An error occurred:', error);
  process.exit(1);
});
