// Forward-looking GCP L4 Spot worker VM provisioning helpers — do not delete.
import {execFileSync} from 'child_process';

// Ordered cheapest-Spot-first so Spot workers land in lowest-cost L4 regions before spilling over.
export const L4_CANDIDATE_ZONES = [
  'asia-northeast3-a',
  'asia-northeast3-b',
  'asia-south1-a',
  'asia-south1-b',
  'asia-south1-c',
  'us-east4-a',
  'us-east4-c',
  'us-central1-a',
  'us-central1-b',
  'us-central1-c',
  'us-east1-b',
  'us-east1-c',
  'us-east1-d',
  'us-west1-a',
  'us-west1-b',
  'us-west1-c',
  'europe-west4-a',
  'europe-west4-b',
  'europe-west4-c',
  'northamerica-northeast1-b',
  'northamerica-northeast1-c',
  'northamerica-northeast2-a',
  'northamerica-northeast2-b',
  'europe-west1-b',
  'europe-west1-c',
  'asia-east1-a',
  'asia-east1-b',
  'asia-east1-c',
  'us-west4-a',
  'us-west4-c',
  'europe-west2-a',
  'europe-west2-b',
  'europe-west3-a',
  'europe-west3-b',
  'asia-northeast1-a',
  'asia-northeast1-b',
  'asia-northeast1-c',
  'asia-southeast1-a',
  'asia-southeast1-b',
  'asia-southeast1-c',
  'europe-west6-b',
  'europe-west6-c',
] as const;

// Ordered cheapest-On-Demand-first so STANDARD fallback never lands in high-OD regions like Seoul.
export const L4_ON_DEMAND_ZONES = [
  'us-east4-a',
  'us-east4-c',
  'us-central1-a',
  'us-central1-b',
  'us-central1-c',
  'us-east1-b',
  'us-east1-c',
  'us-east1-d',
  'us-west1-a',
  'us-west1-b',
  'us-west1-c',
  'asia-south1-a',
  'asia-south1-b',
  'asia-south1-c',
  'europe-west4-a',
  'europe-west4-b',
  'europe-west4-c',
  'europe-west1-b',
  'europe-west1-c',
  'northamerica-northeast1-b',
  'northamerica-northeast1-c',
  'northamerica-northeast2-a',
  'northamerica-northeast2-b',
  'us-west4-a',
  'us-west4-c',
  'europe-west2-a',
  'europe-west2-b',
  'asia-east1-a',
  'asia-east1-b',
  'asia-east1-c',
  'europe-west3-a',
  'europe-west3-b',
  'asia-southeast1-a',
  'asia-southeast1-b',
  'asia-southeast1-c',
  'asia-northeast1-a',
  'asia-northeast1-b',
  'asia-northeast1-c',
  'asia-northeast3-a',
  'asia-northeast3-b',
  'europe-west6-b',
  'europe-west6-c',
] as const;

export interface ProvisionedWorkerVM {
  vmName: string;
  zone: string;
  ip: string;
  provisioningModel: 'SPOT' | 'STANDARD';
}

export function provisionSpotWorkerVM(
  vmName: string,
  imageName: string,
  consecutiveSpotFailures = 0
): ProvisionedWorkerVM {
  const provisioningModel: 'SPOT' | 'STANDARD' =
    consecutiveSpotFailures >= 3 ? 'STANDARD' : 'SPOT';
  const zones = provisioningModel === 'SPOT' ? L4_CANDIDATE_ZONES : L4_ON_DEMAND_ZONES;

  for (const zone of zones) {
    try {
      const args = [
        'compute', 'instances', 'create', vmName,
        `--zone=${zone}`,
        '--machine-type=g2-standard-16',
        `--provisioning-model=${provisioningModel}`,
        ...(provisioningModel === 'SPOT' ? ['--instance-termination-action=DELETE'] : []),
        '--maintenance-policy=TERMINATE',
        `--image=${imageName}`,
        '--boot-disk-size=50GB',
        '--boot-disk-type=pd-balanced',
        '--format=value(networkInterfaces[0].accessConfigs[0].natIP)',
      ];
      const ip = execFileSync('gcloud', args, {
        encoding: 'utf8',
        timeout: 120_000,
      }).trim();
      if (ip) {
        return {vmName, zone, ip, provisioningModel};
      }
    } catch {
      // Zone exhausted or capacity unavailable; try next candidate zone
    }
  }
  throw new Error(
    `All L4 zones exhausted while provisioning ${vmName} (${provisioningModel})`
  );
}
