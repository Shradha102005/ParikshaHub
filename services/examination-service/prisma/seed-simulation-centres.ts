import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface SimulationCentreDefinition {
  centreCode: string;
  centreName: string;
  districtCode: string;
  districtName: string;
  fullAddress: string;
  totalSeatCapacity: number;
  capacityTier: 'HIGH' | 'MEDIUM' | 'LOW';
  accessibilityFacilities: {
    wheelchairAccess: boolean;
    groundFloorAvailable: boolean;
    scribeRoomSupport: boolean;
    accessibleWashroom: boolean;
    notes?: string;
  };
  availableSessions: Array<{
    examDate: string;
    shift: string;
    sessionKey: string;
  }>;
}

const SESSION_MORNING = {
  examDate: '2026-10-18',
  shift: 'Forenoon (09:30 AM - 12:30 PM)',
  sessionKey: '2026-10-18|FORENOON (09:30 AM - 12:30 PM)',
};

const SESSION_AFTERNOON = {
  examDate: '2026-10-18',
  shift: 'Afternoon (02:00 PM - 05:00 PM)',
  sessionKey: '2026-10-18|AFTERNOON (02:00 PM - 05:00 PM)',
};

export const SIMULATION_CENTRE_DEFINITIONS: ReadonlyArray<SimulationCentreDefinition> = [
  // Hyderabad (3 centres, 1,200 seats)
  {
    centreCode: 'SIM-HYD-01',
    centreName: 'Deccan Arena Testing Block (Simulated)',
    districtCode: 'TG-HYD',
    districtName: 'Hyderabad',
    fullAddress: 'Plot 42, Jubilee Hills Sector-B (Simulation Campus), Hyderabad, Telangana 500033',
    totalSeatCapacity: 500,
    capacityTier: 'HIGH',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
      accessibleWashroom: true,
      notes: 'Simulation high-capacity full PwBD & scribe hub',
    },
    availableSessions: [SESSION_MORNING, SESSION_AFTERNOON],
  },
  {
    centreCode: 'SIM-HYD-02',
    centreName: 'Charminar Innovation Hall (Simulated)',
    districtCode: 'TG-HYD',
    districtName: 'Hyderabad',
    fullAddress: '18-4-91, Old City Tech Corridor (Simulation Campus), Hyderabad, Telangana 500002',
    totalSeatCapacity: 420,
    capacityTier: 'HIGH',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: false,
      accessibleWashroom: true,
      notes: 'Simulation high-capacity wheelchair & ground-floor hub (no scribe rooms)',
    },
    availableSessions: [SESSION_MORNING, SESSION_AFTERNOON],
  },
  {
    centreCode: 'SIM-HYD-03',
    centreName: 'Begumpet Aviation Academy Annex (Simulated)',
    districtCode: 'TG-HYD',
    districtName: 'Hyderabad',
    fullAddress: 'Road No. 9, Rasoolpura Enclave (Simulation Campus), Hyderabad, Telangana 500016',
    totalSeatCapacity: 280,
    capacityTier: 'MEDIUM',
    accessibilityFacilities: {
      wheelchairAccess: false,
      groundFloorAvailable: false,
      scribeRoomSupport: false,
      accessibleWashroom: false,
      notes: 'Simulation standard multi-storey testing block',
    },
    availableSessions: [SESSION_MORNING],
  },

  // Rangareddy (2 centres, 780 seats)
  {
    centreCode: 'SIM-RRD-01',
    centreName: 'Gachibowli IT Park Assessment Tower (Simulated)',
    districtCode: 'TG-RRD',
    districtName: 'Rangareddy',
    fullAddress: 'Financial District Lane 4 (Simulation Campus), Rangareddy, Telangana 500032',
    totalSeatCapacity: 480,
    capacityTier: 'HIGH',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
      accessibleWashroom: true,
      notes: 'Simulation accessible hub with dedicated scribe rooms',
    },
    availableSessions: [SESSION_MORNING, SESSION_AFTERNOON],
  },
  {
    centreCode: 'SIM-RRD-02',
    centreName: 'Shamshabad Aero Logistics Hall (Simulated)',
    districtCode: 'TG-RRD',
    districtName: 'Rangareddy',
    fullAddress: 'Airport Approach Sector 11 (Simulation Campus), Rangareddy, Telangana 501218',
    totalSeatCapacity: 300,
    capacityTier: 'MEDIUM',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: false,
      scribeRoomSupport: true,
      accessibleWashroom: true,
      notes: 'Simulation ramp-elevator accessible & scribe supported',
    },
    availableSessions: [SESSION_MORNING],
  },

  // Medchal-Malkajgiri (2 centres, 580 seats)
  {
    centreCode: 'SIM-MDL-01',
    centreName: 'Kompally Central Polytechnic Block (Simulated)',
    districtCode: 'TG-MDL',
    districtName: 'Medchal-Malkajgiri',
    fullAddress: 'NH-44 Service Road Km 18 (Simulation Campus), Medchal-Malkajgiri, Telangana 500014',
    totalSeatCapacity: 380,
    capacityTier: 'HIGH',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
      accessibleWashroom: true,
    },
    availableSessions: [SESSION_MORNING, SESSION_AFTERNOON],
  },
  {
    centreCode: 'SIM-MDL-02',
    centreName: 'Uppal Eastern Commerce Institute (Simulated)',
    districtCode: 'TG-MDL',
    districtName: 'Medchal-Malkajgiri',
    fullAddress: 'Survey 78, Industrial Park (Simulation Campus), Medchal-Malkajgiri, Telangana 500039',
    totalSeatCapacity: 200,
    capacityTier: 'MEDIUM',
    accessibilityFacilities: {
      wheelchairAccess: false,
      groundFloorAvailable: true,
      scribeRoomSupport: false,
      accessibleWashroom: false,
      notes: 'Ground floor testing wings only',
    },
    availableSessions: [SESSION_AFTERNOON],
  },

  // Hanumakonda (2 centres, 520 seats)
  {
    centreCode: 'SIM-HNK-01',
    centreName: 'Kazipet Junction Knowledge Centre (Simulated)',
    districtCode: 'TG-HNK',
    districtName: 'Hanumakonda',
    fullAddress: 'Railway Enclave Road (Simulation Campus), Hanumakonda, Telangana 506003',
    totalSeatCapacity: 340,
    capacityTier: 'MEDIUM',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
      accessibleWashroom: true,
    },
    availableSessions: [SESSION_MORNING, SESSION_AFTERNOON],
  },
  {
    centreCode: 'SIM-HNK-02',
    centreName: 'Subedari Academic Wing (Simulated)',
    districtCode: 'TG-HNK',
    districtName: 'Hanumakonda',
    fullAddress: 'Block C, Hunters Lane (Simulation Campus), Hanumakonda, Telangana 506001',
    totalSeatCapacity: 180,
    capacityTier: 'MEDIUM',
    accessibilityFacilities: {
      wheelchairAccess: false,
      groundFloorAvailable: false,
      scribeRoomSupport: true,
      accessibleWashroom: false,
      notes: 'Scribe room support without wheelchair ramp access',
    },
    availableSessions: [SESSION_MORNING],
  },

  // Warangal (2 centres, 460 seats)
  {
    centreCode: 'SIM-WGL-01',
    centreName: 'Fort Road Textile Testing Campus (Simulated)',
    districtCode: 'TG-WGL',
    districtName: 'Warangal',
    fullAddress: '14-2-55, Fort Gate Avenue (Simulation Campus), Warangal, Telangana 506002',
    totalSeatCapacity: 320,
    capacityTier: 'MEDIUM',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: false,
      accessibleWashroom: true,
    },
    availableSessions: [SESSION_MORNING, SESSION_AFTERNOON],
  },
  {
    centreCode: 'SIM-WGL-02',
    centreName: 'Enumamula Market Yard Hall (Simulated)',
    districtCode: 'TG-WGL',
    districtName: 'Warangal',
    fullAddress: 'Ring Road Block 5 (Simulation Campus), Warangal, Telangana 506006',
    totalSeatCapacity: 140,
    capacityTier: 'LOW',
    accessibilityFacilities: {
      wheelchairAccess: false,
      groundFloorAvailable: true,
      scribeRoomSupport: false,
      accessibleWashroom: false,
    },
    availableSessions: [SESSION_AFTERNOON],
  },

  // Karimnagar (2 centres, 450 seats)
  {
    centreCode: 'SIM-KRM-01',
    centreName: 'Manair Riverfront Digital Hub (Simulated)',
    districtCode: 'TG-KRM',
    districtName: 'Karimnagar',
    fullAddress: 'Bypass Link Sector 2 (Simulation Campus), Karimnagar, Telangana 505001',
    totalSeatCapacity: 300,
    capacityTier: 'MEDIUM',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
      accessibleWashroom: true,
    },
    availableSessions: [SESSION_MORNING, SESSION_AFTERNOON],
  },
  {
    centreCode: 'SIM-KRM-02',
    centreName: 'Kothapally Trade Training Annex (Simulated)',
    districtCode: 'TG-KRM',
    districtName: 'Karimnagar',
    fullAddress: 'Station West Lane (Simulation Campus), Karimnagar, Telangana 505451',
    totalSeatCapacity: 150,
    capacityTier: 'LOW',
    accessibilityFacilities: {
      wheelchairAccess: false,
      groundFloorAvailable: false,
      scribeRoomSupport: false,
      accessibleWashroom: false,
    },
    availableSessions: [SESSION_MORNING],
  },

  // Nizamabad (2 centres, 430 seats)
  {
    centreCode: 'SIM-NZB-01',
    centreName: 'Dichpally Science & Testing Complex (Simulated)',
    districtCode: 'TG-NZB',
    districtName: 'Nizamabad',
    fullAddress: 'NH-44 North Corridor (Simulation Campus), Nizamabad, Telangana 503175',
    totalSeatCapacity: 290,
    capacityTier: 'MEDIUM',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
      accessibleWashroom: true,
    },
    availableSessions: [SESSION_MORNING, SESSION_AFTERNOON],
  },
  {
    centreCode: 'SIM-NZB-02',
    centreName: 'Bodhan Road Civic Examination Block (Simulated)',
    districtCode: 'TG-NZB',
    districtName: 'Nizamabad',
    fullAddress: 'Vinayak Nagar Ext (Simulation Campus), Nizamabad, Telangana 503001',
    totalSeatCapacity: 140,
    capacityTier: 'LOW',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: false,
      accessibleWashroom: false,
    },
    availableSessions: [SESSION_AFTERNOON],
  },

  // Khammam (1 centre, 260 seats)
  {
    centreCode: 'SIM-KHM-01',
    centreName: 'Wyra Reservoir Regional Hall (Simulated)',
    districtCode: 'TG-KHM',
    districtName: 'Khammam',
    fullAddress: 'Bypass Avenue Plot 19 (Simulation Campus), Khammam, Telangana 507002',
    totalSeatCapacity: 260,
    capacityTier: 'MEDIUM',
    accessibilityFacilities: {
      wheelchairAccess: true,
      groundFloorAvailable: true,
      scribeRoomSupport: true,
      accessibleWashroom: true,
    },
    availableSessions: [SESSION_MORNING, SESSION_AFTERNOON],
  },

  // Nalgonda (1 centre, 120 seats - low capacity)
  {
    centreCode: 'SIM-NLG-01',
    centreName: 'Devarakonda Road Testing Wing (Simulated)',
    districtCode: 'TG-NLG',
    districtName: 'Nalgonda',
    fullAddress: 'Clock Tower Sector 3 (Simulation Campus), Nalgonda, Telangana 508001',
    totalSeatCapacity: 120,
    capacityTier: 'LOW',
    accessibilityFacilities: {
      wheelchairAccess: false,
      groundFloorAvailable: true,
      scribeRoomSupport: false,
      accessibleWashroom: false,
    },
    availableSessions: [SESSION_MORNING],
  },

  // Mahabubnagar (1 centre, 100 seats - constrained low-capacity non-accessible district for overflow/unallocated testing)
  {
    centreCode: 'SIM-MBN-01',
    centreName: 'Jadcherla Industrial Corridor Annex (Simulated)',
    districtCode: 'TG-MBN',
    districtName: 'Mahabubnagar',
    fullAddress: 'Unit 7, Station Enclave (Simulation Campus), Mahabubnagar, Telangana 509001',
    totalSeatCapacity: 100,
    capacityTier: 'LOW',
    accessibilityFacilities: {
      wheelchairAccess: false,
      groundFloorAvailable: false,
      scribeRoomSupport: false,
      accessibleWashroom: false,
      notes: 'Constrained capacity & standard upper-floor testing block',
    },
    availableSessions: [SESSION_MORNING],
  },
];

function loadAdminSecret(): string {
  if (process.env.EXAMINATION_ADMIN_SECRET) return process.env.EXAMINATION_ADMIN_SECRET;
  if (process.env.PAYMENT_ADMIN_SECRET) return process.env.PAYMENT_ADMIN_SECRET;
  try {
    const envText = readFileSync(path.resolve('.env'), 'utf8');
    for (const line of envText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (k === 'EXAMINATION_ADMIN_SECRET' && v) return v;
      if (k === 'PAYMENT_ADMIN_SECRET' && v) return v;
    }
  } catch {
    // fallback
  }
  return 'change_me_payment_admin_secret';
}

async function apiJson<T>(url: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const text = await res.text();
  const body = text ? (JSON.parse(text) as T) : ({} as T);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${url}: ${JSON.stringify(body)}`);
  }
  return { status: res.status, body };
}

export interface SeedSimulationCentresResult {
  totalSeededOrUpdated: number;
  createdCount: number;
  updatedCount: number;
  skippedRealCount: number;
  totalSimulationCentresInDb: number;
  byDistrict: Array<{
    districtName: string;
    centreCount: number;
    totalCapacity: number;
    centres: Array<{
      id: string;
      centreCode: string;
      centreName: string;
      totalSeatCapacity: number;
      accessibilityFacilities: {
        wheelchairAccess: boolean;
        groundFloorAvailable: boolean;
        scribeRoomSupport: boolean;
        accessibleWashroom: boolean;
      };
      availableSessions: Array<{ examDate: string; shift: string; sessionKey: string }>;
      isSimulation: boolean;
    }>;
  }>;
  defaultExamSchedule: {
    examId: string;
    examDate: string | null;
    shift: string | null;
    sessionKey: string;
  } | null;
}

export async function seedSimulationCentresViaApi(options: {
  applicationServiceUrl?: string;
  examinationServiceUrl?: string;
  adminSecret?: string;
  defaultRecruitmentId?: string;
} = {}): Promise<SeedSimulationCentresResult> {
  const appUrl = (
    options.applicationServiceUrl ??
    process.env.APPLICATION_SERVICE_URL ??
    'http://localhost:3001'
  ).replace(/\/+$/, '');
  const examUrl = (
    options.examinationServiceUrl ??
    process.env.EXAMINATION_SERVICE_URL ??
    'http://localhost:3002'
  ).replace(/\/+$/, '');
  const adminSecret = options.adminSecret ?? loadAdminSecret();
  const defaultExamId = options.defaultRecruitmentId ?? '11111111-1111-4111-8111-111111111101';

  // 1. Fetch active Telangana districts from application-service master data API
  const { body: distRes } = await apiJson<{
    districts: Array<{ id: string; stateId: string; name: string; code: string; isActive: boolean }>;
  }>(`${appUrl}/locations/districts`);

  const byCode = new Map(distRes.districts.map((d) => [d.code, d]));

  // 2. Fetch existing centres so we NEVER overwrite or delete genuine non-simulation centres
  const { body: existingList } = await apiJson<{
    centres: Array<{
      id: string;
      centreCode: string;
      isSimulation?: boolean;
      isTestData: boolean;
    }>;
  }>(`${examUrl}/centres?includeTest=true`, {
    headers: { 'x-admin-secret': adminSecret },
  });
  const existingByCode = new Map(existingList.centres.map((c) => [c.centreCode, c]));

  let createdCount = 0;
  let updatedCount = 0;
  let skippedRealCount = 0;

  for (const def of SIMULATION_CENTRE_DEFINITIONS) {
    const dist = byCode.get(def.districtCode);
    if (!dist) {
      throw new Error(
        `Required Telangana district ${def.districtName} (${def.districtCode}) not found in application-service`,
      );
    }

    const existing = existingByCode.get(def.centreCode);
    if (existing && !existing.isSimulation) {
      // Never modify or overwrite a non-simulation real centre
      skippedRealCount += 1;
      continue;
    }

    if (existing) {
      await apiJson(`${examUrl}/centres/${existing.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-secret': adminSecret,
        },
        body: JSON.stringify({
          centreName: def.centreName,
          districtId: dist.id,
          stateId: dist.stateId,
          fullAddress: def.fullAddress,
          totalSeatCapacity: def.totalSeatCapacity,
          accessibilityFacilities: def.accessibilityFacilities,
          availableSessions: def.availableSessions,
          isActive: true,
          isTestData: false,
          isSimulation: true,
        }),
      });
      updatedCount += 1;
    } else {
      await apiJson(`${examUrl}/centres`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-secret': adminSecret,
        },
        body: JSON.stringify({
          centreName: def.centreName,
          centreCode: def.centreCode,
          districtId: dist.id,
          stateId: dist.stateId,
          fullAddress: def.fullAddress,
          totalSeatCapacity: def.totalSeatCapacity,
          accessibilityFacilities: def.accessibilityFacilities,
          availableSessions: def.availableSessions,
          isActive: true,
          isTestData: false,
          isSimulation: true,
        }),
      });
      createdCount += 1;
    }
  }

  // 3. Ensure default open recruitment has an ExaminationSchedule configured (if not already customized)
  let defaultExamSchedule: SeedSimulationCentresResult['defaultExamSchedule'] = null;
  try {
    const { body: schedCheck } = await apiJson<{
      schedule: { examId: string; examDate: string | null; shift: string | null; sessionKey: string };
    }>(`${examUrl}/examinations/${defaultExamId}/schedule`, {
      headers: { 'x-admin-secret': adminSecret },
    });
    if (!schedCheck.schedule.examDate || !schedCheck.schedule.shift) {
      const { body: updatedSched } = await apiJson<{
        schedule: { examId: string; examDate: string | null; shift: string | null; sessionKey: string };
      }>(`${examUrl}/examinations/${defaultExamId}/schedule`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'x-admin-secret': adminSecret,
        },
        body: JSON.stringify({
          examDate: SESSION_MORNING.examDate,
          shift: SESSION_MORNING.shift,
        }),
      });
      defaultExamSchedule = updatedSched.schedule;
    } else {
      defaultExamSchedule = schedCheck.schedule;
    }
  } catch {
    // Non-fatal if custom server test lacks default recruitment schedule
  }

  // 4. Query authoritative verification listing via GET /centres?isSimulation=true
  const { body: verifiedList } = await apiJson<{
    centres: Array<{
      id: string;
      districtName: string | null;
      centreCode: string;
      centreName: string;
      totalSeatCapacity: number;
      accessibilityFacilities: {
        wheelchairAccess: boolean;
        groundFloorAvailable: boolean;
        scribeRoomSupport: boolean;
        accessibleWashroom: boolean;
      };
      availableSessions: Array<{ examDate: string; shift: string; sessionKey: string }>;
      isSimulation: boolean;
    }>;
  }>(`${examUrl}/centres?isSimulation=true`);

  const grouped = new Map<string, typeof verifiedList.centres>();
  for (const c of verifiedList.centres) {
    const dName = c.districtName ?? 'Unknown';
    const arr = grouped.get(dName) ?? [];
    arr.push(c);
    grouped.set(dName, arr);
  }

  const byDistrict = Array.from(grouped.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([districtName, centres]) => ({
      districtName,
      centreCount: centres.length,
      totalCapacity: centres.reduce((acc, item) => acc + item.totalSeatCapacity, 0),
      centres,
    }));

  return {
    totalSeededOrUpdated: createdCount + updatedCount,
    createdCount,
    updatedCount,
    skippedRealCount,
    totalSimulationCentresInDb: verifiedList.centres.length,
    byDistrict,
    defaultExamSchedule,
  };
}

if (
  import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('seed-simulation-centres.ts')
) {
  seedSimulationCentresViaApi()
    .then((summary) => {
      console.log('=== ParikshaHub Simulation Examination Centres Verification ===');
      console.log(
        `Seeded/Verified ${summary.totalSimulationCentresInDb} simulation centres (created=${summary.createdCount}, updated=${summary.updatedCount}, skippedReal=${summary.skippedRealCount})`,
      );
      if (summary.defaultExamSchedule) {
        console.log(
          `Default Recruitment Schedule: examId=${summary.defaultExamSchedule.examId}, examDate=${summary.defaultExamSchedule.examDate}, shift="${summary.defaultExamSchedule.shift}"`,
        );
      }
      let grandTotalSeats = 0;
      for (const group of summary.byDistrict) {
        grandTotalSeats += group.totalCapacity;
        console.log(
          `\n[${group.districtName}] Centres=${group.centreCount} | Total Capacity=${group.totalCapacity} seats`,
        );
        for (const c of group.centres) {
          const f = c.accessibilityFacilities;
          const sessionsStr = c.availableSessions.map((s) => `${s.examDate} (${s.shift})`).join('; ');
          console.log(
            `  - ${c.centreCode} | ${c.centreName} | cap=${c.totalSeatCapacity} | isSimulation=${c.isSimulation} | wheelchair=${f.wheelchairAccess}, groundFloor=${f.groundFloorAvailable}, scribe=${f.scribeRoomSupport}, washroom=${f.accessibleWashroom} | sessions=[${sessionsStr}]`,
          );
        }
      }
      console.log(`\nGrand Total Simulation Capacity across ${summary.byDistrict.length} districts: ${grandTotalSeats} seats`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
