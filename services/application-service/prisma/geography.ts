import type { PrismaClient } from '../generated/prisma/index.js';

export const TELANGANA_STATE = {
  id: '22222222-2222-4222-8222-000000000001',
  country: 'India',
  name: 'Telangana',
  code: 'TG',
} as const;

export const TELANGANA_DISTRICTS: ReadonlyArray<{
  id: string;
  name: string;
  code: string;
}> = [
  { id: '33333333-3333-4333-8333-000000000001', name: 'Adilabad', code: 'TG-ADB' },
  { id: '33333333-3333-4333-8333-000000000002', name: 'Bhadradri Kothagudem', code: 'TG-BHK' },
  { id: '33333333-3333-4333-8333-000000000003', name: 'Hanumakonda', code: 'TG-HNK' },
  { id: '33333333-3333-4333-8333-000000000004', name: 'Hyderabad', code: 'TG-HYD' },
  { id: '33333333-3333-4333-8333-000000000005', name: 'Jagtial', code: 'TG-JGT' },
  { id: '33333333-3333-4333-8333-000000000006', name: 'Jangaon', code: 'TG-JNG' },
  { id: '33333333-3333-4333-8333-000000000007', name: 'Jayashankar Bhupalpally', code: 'TG-JBP' },
  { id: '33333333-3333-4333-8333-000000000008', name: 'Jogulamba Gadwal', code: 'TG-JGD' },
  { id: '33333333-3333-4333-8333-000000000009', name: 'Kamareddy', code: 'TG-KMR' },
  { id: '33333333-3333-4333-8333-000000000010', name: 'Karimnagar', code: 'TG-KRM' },
  { id: '33333333-3333-4333-8333-000000000011', name: 'Khammam', code: 'TG-KHM' },
  { id: '33333333-3333-4333-8333-000000000012', name: 'Kumuram Bheem', code: 'TG-KBM' },
  { id: '33333333-3333-4333-8333-000000000013', name: 'Mahabubabad', code: 'TG-MBB' },
  { id: '33333333-3333-4333-8333-000000000014', name: 'Mahabubnagar', code: 'TG-MBN' },
  { id: '33333333-3333-4333-8333-000000000015', name: 'Mancherial', code: 'TG-MNC' },
  { id: '33333333-3333-4333-8333-000000000016', name: 'Medak', code: 'TG-MDK' },
  { id: '33333333-3333-4333-8333-000000000017', name: 'Medchal-Malkajgiri', code: 'TG-MDL' },
  { id: '33333333-3333-4333-8333-000000000018', name: 'Mulugu', code: 'TG-MLG' },
  { id: '33333333-3333-4333-8333-000000000019', name: 'Nagarkurnool', code: 'TG-NGK' },
  { id: '33333333-3333-4333-8333-000000000020', name: 'Nalgonda', code: 'TG-NLG' },
  { id: '33333333-3333-4333-8333-000000000021', name: 'Narayanpet', code: 'TG-NRP' },
  { id: '33333333-3333-4333-8333-000000000022', name: 'Nirmal', code: 'TG-NRM' },
  { id: '33333333-3333-4333-8333-000000000023', name: 'Nizamabad', code: 'TG-NZB' },
  { id: '33333333-3333-4333-8333-000000000024', name: 'Peddapalli', code: 'TG-PDP' },
  { id: '33333333-3333-4333-8333-000000000025', name: 'Rajanna Sircilla', code: 'TG-RJS' },
  { id: '33333333-3333-4333-8333-000000000026', name: 'Rangareddy', code: 'TG-RRD' },
  { id: '33333333-3333-4333-8333-000000000027', name: 'Sangareddy', code: 'TG-SGD' },
  { id: '33333333-3333-4333-8333-000000000028', name: 'Siddipet', code: 'TG-SDP' },
  { id: '33333333-3333-4333-8333-000000000029', name: 'Suryapet', code: 'TG-SRP' },
  { id: '33333333-3333-4333-8333-000000000030', name: 'Vikarabad', code: 'TG-VKB' },
  { id: '33333333-3333-4333-8333-000000000031', name: 'Wanaparthy', code: 'TG-WNP' },
  { id: '33333333-3333-4333-8333-000000000032', name: 'Warangal', code: 'TG-WGL' },
  { id: '33333333-3333-4333-8333-000000000033', name: 'Yadadri Bhuvanagiri', code: 'TG-YBG' },
];

export async function seedGeography(prisma: PrismaClient): Promise<{
  stateId: string;
  districtCount: number;
}> {
  const state = await prisma.state.upsert({
    where: { code: TELANGANA_STATE.code },
    update: {
      country: TELANGANA_STATE.country,
      name: TELANGANA_STATE.name,
      isActive: true,
    },
    create: {
      id: TELANGANA_STATE.id,
      country: TELANGANA_STATE.country,
      name: TELANGANA_STATE.name,
      code: TELANGANA_STATE.code,
      isActive: true,
    },
  });

  for (const district of TELANGANA_DISTRICTS) {
    await prisma.district.upsert({
      where: { code: district.code },
      update: {
        stateId: state.id,
        name: district.name,
        isActive: true,
      },
      create: {
        id: district.id,
        stateId: state.id,
        name: district.name,
        code: district.code,
        isActive: true,
      },
    });
  }

  return {
    stateId: state.id,
    districtCount: TELANGANA_DISTRICTS.length,
  };
}
