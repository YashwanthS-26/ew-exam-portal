import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import path from 'path';
import { isProductionEnvironment } from './secrets';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const supabaseUrl = (process.env.SUPABASE_URL || '').trim() ||
    (isProductionEnvironment() ? '' : 'https://xveakbhekknxpuxzafju.supabase.co');
const supabaseKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim() ||
    (isProductionEnvironment() ? '' : 'dev_placeholder_key');

if (!supabaseUrl || !supabaseKey) {
    throw new Error('FATAL CONFIGURATION ERROR: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
}

export const supabase = createClient(supabaseUrl, supabaseKey);
