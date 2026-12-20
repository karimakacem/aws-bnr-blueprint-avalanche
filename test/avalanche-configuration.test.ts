// Copyright 2026 Karim Akacem
// SPDX-License-Identifier: Apache-2.0
//
// Runs inside an aws-blockchain-node-runners checkout with this blueprint
// installed (see .github/workflows/ci.yml): copy this file to test/integration/.

import * as fs from 'fs';
import * as path from 'path';
import { ConfigurationLoader } from '../../lib/core/configuration-loader';
import { DeploymentMode } from '../../lib/interfaces/enums';

const BLUEPRINT = path.join(process.cwd(), 'node_modules', 'aws-bnr-blueprint-avalanche');
const CONFIG = 'avalanchego-v1.15.4-full.yml';
const SAMPLES: Array<{ file: string; network: string; mode: DeploymentMode; cpu: string; minDataGiB: number }> = [
    { file: '.env-mainnet-avalanchego-full', network: 'mainnet', mode: DeploymentMode.SINGLE_NODE, cpu: 'x86_64', minDataGiB: 1800 },
    { file: '.env-mainnet-avalanchego-full-arm64', network: 'mainnet', mode: DeploymentMode.SINGLE_NODE, cpu: 'ARM_64', minDataGiB: 1800 },
    { file: '.env-mainnet-avalanchego-full-ha', network: 'mainnet', mode: DeploymentMode.HA_NODES, cpu: 'x86_64', minDataGiB: 1800 },
    { file: '.env-fuji-avalanchego-full', network: 'fuji', mode: DeploymentMode.SINGLE_NODE, cpu: 'x86_64', minDataGiB: 900 },
];

describe('Avalanche Protocol Configuration', () => {
    let configLoader: ConfigurationLoader;

    beforeEach(() => {
        configLoader = new ConfigurationLoader('blueprints');
    });

    describe('Protocol Configuration', () => {
        it('should load the Avalanche protocol configuration', () => {
            const protocolConfig = configLoader.loadProtocolConfig('avalanche');

            expect(protocolConfig.BLOCKCHAIN_PROTOCOL).toBe('avalanche');
            expect(protocolConfig.supportedDeploymentModes).toContain(DeploymentMode.SINGLE_NODE);
            expect(protocolConfig.supportedDeploymentModes).toContain(DeploymentMode.HA_NODES);
            expect(protocolConfig.BC_NETWORKS).toEqual(['mainnet', 'fuji']);
        });

        it('should default to the pinned client configuration', () => {
            const protocolConfig = configLoader.loadProtocolConfig('avalanche');

            expect(protocolConfig.defaultConfiguration).toBe(CONFIG);
            expect(protocolConfig.availableConfigurations.map(c => c.name)).toContain(CONFIG);
        });

        it('should keep the HTTP API VPC-internal and open only the staking/P2P port publicly', () => {
            const protocolConfig = configLoader.loadProtocolConfig('avalanche');
            const ports = Object.fromEntries(protocolConfig.requiredPorts.map(p => [p.port, p]));

            expect(Object.keys(ports).map(Number).sort()).toEqual([9650, 9651]);
            expect(ports[9650].public).toBe(false);
            expect(ports[9651].public).toBe(true);
            protocolConfig.requiredPorts.forEach(p => expect(p.protocol).toBe('tcp'));
        });

        it('should health-check the AvalancheGo /ext/health endpoint', () => {
            const protocolConfig = configLoader.loadProtocolConfig('avalanche');

            expect(protocolConfig.monitoring.healthCheckPath).toBe('/ext/health');
        });
    });

    describe.each(SAMPLES)('Sample $file', ({ file, network, mode, cpu, minDataGiB }) => {
        const envPath = path.join(BLUEPRINT, 'samples', file);

        it('should load with the expected network, mode, CPU and client configuration', () => {
            const envConfig = configLoader.loadEnvironmentConfig(envPath);

            expect(envConfig.BLOCKCHAIN_PROTOCOL).toBe('avalanche');
            expect(envConfig.BC_NETWORK).toBe(network);
            expect(envConfig.DEPLOYMENT_MODE).toBe(mode);
            expect(envConfig.CPU_TYPE).toBe(cpu);
            expect(envConfig.CLIENT_CONFIG).toBe(CONFIG);
        });

        it('should pass configuration validation apart from the account ID placeholder', () => {
            // Samples ship the repo-wide AWS_ACCOUNT_ID placeholder; users set
            // their own. Every other validation rule must pass. (The stand-in ID
            // is built at runtime so git-secrets does not flag a literal.)
            const envConfig = configLoader.loadEnvironmentConfig(envPath);
            const result = configLoader.validateConfiguration({ ...envConfig, AWS_ACCOUNT_ID: '1'.repeat(12) });

            expect(result.errors).toEqual([]);
            expect(result.isValid).toBe(true);
        });

        it('should put /data on the NVMe instance store with room for the chain', () => {
            const envConfig = configLoader.loadEnvironmentConfig(envPath);
            const dataVol = envConfig.DATA_VOLUMES.find(v => v.MOUNT_PATH === '/data');

            expect(dataVol).toBeDefined();
            expect(dataVol!.TYPE).toBe('instance-store');
            expect(dataVol!.SIZE).toBeGreaterThanOrEqual(minDataGiB);
        });

        it('should leave the framework S3 snapshot restore disabled', () => {
            const envConfig = configLoader.loadEnvironmentConfig(envPath);

            expect(envConfig.SNAPSHOT_ENABLED).toBe(false);
        });
    });

    describe('HA sample', () => {
        it('should only route traffic to fully bootstrapped nodes', () => {
            const envPath = path.join(BLUEPRINT, 'samples', '.env-mainnet-avalanchego-full-ha');
            const envConfig = configLoader.loadEnvironmentConfig(envPath);

            expect(configLoader.validateHAConfigVariables(envConfig).isValid).toBe(true);
            expect(envConfig.HA_CONFIG!.HA_ALB_HEALTHCHECK_PORT).toBe(9650);
            expect(envConfig.HA_CONFIG!.HA_ALB_HEALTHCHECK_PATH).toBe('/ext/health');
            // /ext/health returns 503 until the P, X and C chains finish bootstrapping.
            expect(envConfig.HA_CONFIG!.HA_ALB_HEALTHCHECK_HTTP_CODES).toBe('200');
        });
    });

    describe('C-Chain APIs', () => {
        it('should serve eth_getLogs and filters, which v1.15.3 moved to their own namespaces', () => {
            const marker = fs.readFileSync(path.join(BLUEPRINT, 'configurations', CONFIG), 'utf8');
            const apis = marker.match(/^c_chain_apis: "([^"]+)"$/m)![1].split(',');

            expect(apis).toEqual(expect.arrayContaining(['logs', 'filter', 'subscription', 'chain', 'tx']));
            expect(apis).not.toContain('trace');
        });
    });

    describe('Hardening', () => {
        const nodeSh = fs.readFileSync(path.join(BLUEPRINT, 'user-data', 'node.sh'), 'utf8');

        it('should give AvalancheGo time to stop and keep needrestart away from it', () => {
            const stop = Number(nodeSh.match(/--stop-timeout (\d+)/)![1]);

            expect(Number(nodeSh.match(/^TimeoutStopSec=(\d+)$/m)![1])).toBeGreaterThan(stop);
            expect(nodeSh).toContain('$nrconf{override_rc}{qr(^node\\.service$)} = 0;');
        });
    });

    describe('Sync checker', () => {
        it('should report c1 metrics to the CWAgent namespace', () => {
            const src = fs.readFileSync(path.join(BLUEPRINT, 'user-data', 'syncchecker.sh'), 'utf8');

            expect(src).toContain('--namespace "CWAgent"');
            expect(src).toContain('put_metric c1_block_height');
            expect(src).toContain('put_metric c1_blocks_behind');
        });
    });

    describe('Authorship', () => {
        it('should not carry an Amazon copyright header in any shipped or test file', () => {
            const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
                e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
            const files = ['configurations', 'samples', 'user-data'].flatMap(d => walk(path.join(BLUEPRINT, d)));

            files.push(__filename);
            const amazonHeader = new RegExp(['Copyright', 'Amazon'].join(' '));
            files.forEach(f => {
                expect(fs.readFileSync(f, 'utf8')).not.toMatch(amazonHeader);
            });
        });
    });

    describe('Blueprint files', () => {
        it('should ship the required files', () => {
            ['package.json', 'README.md', 'user-data/node.sh', 'user-data/syncchecker.sh'].forEach(f => {
                expect(fs.existsSync(path.join(BLUEPRINT, f))).toBe(true);
            });
        });

        it('should have a file for every available configuration', () => {
            const protocolConfig = configLoader.loadProtocolConfig('avalanche');

            protocolConfig.availableConfigurations.forEach(config => {
                expect(fs.existsSync(path.join(BLUEPRINT, 'configurations', config.name))).toBe(true);
            });
        });

        it('should pin the AvalancheGo image to the configuration version', () => {
            const version = CONFIG.match(/^avalanchego-(v\d+\.\d+\.\d+)-full\.yml$/)![1];
            const marker = fs.readFileSync(path.join(BLUEPRINT, 'configurations', CONFIG), 'utf8');

            expect(marker).toMatch(new RegExp(`^avalanchego_image: "avaplatform/avalanchego:${version.replace(/\./g, '\\.')}"$`, 'm'));
            expect(marker).not.toMatch(/avalanchego:latest\b/);
        });
    });
});
