-- Step 1: Add REALLOCATION_REQUIRED to AllocationStatus enum in its own transaction.
ALTER TYPE "AllocationStatus" ADD VALUE IF NOT EXISTS 'REALLOCATION_REQUIRED';
