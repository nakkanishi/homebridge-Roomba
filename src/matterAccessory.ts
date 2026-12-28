import type {
  API,
  Logging,
} from 'homebridge';

import {
  RoombaController,
  type RoombaState,
} from './roombaController.js';

const RVC_RUN_MODE = {
  IDLE: 0,
  CLEANING: 1,
} as const;

const RVC_STATE = {
  STOPPED: 0,
  RUNNING: 1,
  PAUSED: 2,
  ERROR: 3,
  SEEKING_CHARGER: 64, // 0x40 (Matter RVC OperationalStateEnum)
  CHARGING: 65,        // 0x41
  DOCKED: 66,          // 0x42
} as const;

const MATTER_REPUBLISH_INTERVAL = 5 * 60_000;

interface MatterApiLike {
  uuid?: {
    generate: (input: string) => string;
  };
  deviceTypes?: {
    RoboticVacuumCleaner?: unknown;
  };
  updateAccessoryState?: (
    uuid: string,
    cluster: string,
    state: Record<string, unknown>,
  ) => Promise<void>;
}

export class RoombaMatterAccessory {
  public readonly UUID: string;
  public readonly displayName: string;

  private readonly matterApi: MatterApiLike | undefined;
  private cachedState: RoombaState | undefined;
  private republishTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly api: API,
    private readonly log: Logging,
    private readonly controller: RoombaController,
    private readonly robotBlid: string,
    displayName: string,
    private readonly sku: string,
  ) {
    this.matterApi = (this.api as unknown as { matter?: MatterApiLike }).matter;
    this.UUID =
      this.matterApi?.uuid?.generate(`homebridge-roomba-pro-matter-${robotBlid}`) ??
      `homebridge-roomba-pro-matter-${robotBlid}`;
    this.displayName = displayName;
  }

  public toAccessory(): Record<string, unknown> {
    return {
      UUID: this.UUID,
      displayName: this.displayName,
      deviceType: this.matterApi?.deviceTypes?.RoboticVacuumCleaner,
      serialNumber: this.robotBlid,
      manufacturer: 'iRobot',
      model: this.sku || 'Roomba',
      firmwareRevision: '1.0.0',
      hardwareRevision: '',
      context: {
        blid: this.robotBlid,
        sku: this.sku,
      },
      clusters: {
        powerSource: {
          status: 0,
          order: 0,
          description: 'Battery',
          batPercentRemaining: 200,
          batChargeLevel: 0,
          batReplaceability: 1,
        },
        rvcRunMode: {
          supportedModes: [
            { label: 'Idle', mode: RVC_RUN_MODE.IDLE, modeTags: [{ value: 16384 }] },
            { label: 'Cleaning', mode: RVC_RUN_MODE.CLEANING, modeTags: [{ value: 16385 }] },
          ],
          currentMode: RVC_RUN_MODE.IDLE,
        },
        rvcCleanMode: {
          supportedModes: [
            { label: 'Vacuum', mode: 0, modeTags: [{ value: 16385 }] },
            { label: 'Vacuum & Mop', mode: 1, modeTags: [{ value: 16385 }, { value: 16386 }] },
          ],
          currentMode: 0,
        },
        rvcOperationalState: {
          operationalStateList: [
            { operationalStateId: RVC_STATE.STOPPED },
            { operationalStateId: RVC_STATE.RUNNING },
            { operationalStateId: RVC_STATE.PAUSED },
            { operationalStateId: RVC_STATE.ERROR },
            { operationalStateId: RVC_STATE.SEEKING_CHARGER },
            { operationalStateId: RVC_STATE.CHARGING },
            { operationalStateId: RVC_STATE.DOCKED },
          ],
          operationalState: RVC_STATE.DOCKED,
        },
      },
      handlers: {
        rvcRunMode: {
          changeToMode: async (request: { newMode?: number }) => {
            await this.handleChangeRunMode(request);
          },
        },
        rvcCleanMode: {
          changeToMode: async () => {
            // Mode switch acknowledged
          },
        },
        rvcOperationalState: {
          pause: async () => {
            await this.controller.stopCleaning();
          },
          resume: async () => {
            await this.controller.startCleaning();
          },
          goHome: async () => {
            await this.controller.returnToDock();
          },
        },
      },
    };
  }

  public start(): void {
    this.controller.onStateChange((state) => {
      this.cachedState = state;
      this.pushMatterState(state);
    });

    this.republishTimer = setInterval(() => {
      if (this.cachedState) {
        this.pushMatterState(this.cachedState);
      }
    }, MATTER_REPUBLISH_INTERVAL);
    this.republishTimer.unref?.();
  }

  private async handleChangeRunMode(request: { newMode?: number }): Promise<void> {
    if (request.newMode === RVC_RUN_MODE.CLEANING) {
      await this.controller.startCleaning();
    } else if (request.newMode === RVC_RUN_MODE.IDLE) {
      await this.controller.stopCleaning();
    }
  }

  private pushMatterState(state: RoombaState): void {
    if (!this.matterApi?.updateAccessoryState) {
      return;
    }

    let operationalState: number;
    let runMode: number;

    if (state.isCleaning) {
      operationalState = RVC_STATE.RUNNING;
      runMode = RVC_RUN_MODE.CLEANING;
    } else if (state.isCharging) {
      operationalState = RVC_STATE.CHARGING;
      runMode = RVC_RUN_MODE.IDLE;
    } else if (state.isDocked) {
      operationalState = RVC_STATE.DOCKED;
      runMode = RVC_RUN_MODE.IDLE;
    } else {
      operationalState = RVC_STATE.STOPPED;
      runMode = RVC_RUN_MODE.IDLE;
    }

    this.matterApi
      .updateAccessoryState(this.UUID, 'rvcOperationalState', { operationalState })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.log.debug(`[Matter/${this.displayName}] Operational state push error: ${message}`);
      });

    this.matterApi
      .updateAccessoryState(this.UUID, 'rvcRunMode', { currentMode: runMode })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.log.debug(`[Matter/${this.displayName}] Run mode push error: ${message}`);
      });

    const batPercentRemaining = Math.max(0, Math.min(200, Math.round(state.batteryLevel * 2)));
    const batChargeLevel = state.batteryLevel <= 5 ? 2 : state.batteryLevel <= 15 ? 1 : 0;

    this.matterApi
      .updateAccessoryState(this.UUID, 'powerSource', {
        batPercentRemaining,
        batChargeLevel,
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.log.debug(`[Matter/${this.displayName}] Battery push error: ${message}`);
      });
  }
}
