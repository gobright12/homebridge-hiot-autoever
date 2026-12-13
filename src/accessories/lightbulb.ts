import type { API, CharacteristicValue, Logger, PlatformAccessory, Service } from 'homebridge';

import type { HiotClient } from '../api/client.js';
import type { BrightnessState, DeviceCommand, DeviceResponse } from '../api/types.js';
import type { HiotAccessoryContext } from '../platform.js';
import type { PollableHandler } from '../poller.js';

const MANUFACTURER = 'Hi-oT (Hyundai Autoever)';

function parseBrightnessLevel(raw: string | undefined): number | undefined {
  return typeof raw === 'string' && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw))
    ? Number(raw)
    : undefined;
}

/**
 * Maps Hi-oT LGT (lighting) and LGD (dimming lighting) to HomeKit Lightbulb.
 *
 * Reads happen through the platform's background poller, which calls
 * {@link LightbulbAccessory.updateState} on each tick and pushes the
 * value into the HomeKit cache via `service.updateCharacteristic`.
 * HomeKit reads from the cache, so this class registers no onGet.
 *
 * Writes hit the backend immediately through `client.exeDeviceBatch`.
 */
export class LightbulbAccessory implements PollableHandler {
  public readonly devicecd: string;
  public readonly devicetypecd: string;
  private readonly service: Service;
  private brightnessRange?: { min: number; max: number };

  constructor(
    private readonly api: API,
    private readonly log: Logger,
    private readonly accessory: PlatformAccessory,
    private readonly client: HiotClient,
  ) {
    const { Service: HapService, Characteristic } = this.api.hap;
    const ctx = this.context();
    this.devicecd = ctx.devicecd;
    this.devicetypecd = ctx.devicetypecd;

    const info =
      this.accessory.getService(HapService.AccessoryInformation) ??
      this.accessory.addService(HapService.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, MANUFACTURER)
      .setCharacteristic(Characteristic.Model, ctx.devicetypecd)
      .setCharacteristic(Characteristic.SerialNumber, ctx.devicecd);

    this.service =
      this.accessory.getService(HapService.Lightbulb) ??
      this.accessory.addService(HapService.Lightbulb);

    this.service.getCharacteristic(Characteristic.On).onSet(this.handleOnSet.bind(this));
    if (this.devicetypecd === 'LGD') {
      this.service
        .getCharacteristic(Characteristic.Brightness)
        .onSet(this.handleBrightnessSet.bind(this));
    }
  }

  private context(): HiotAccessoryContext {
    return this.accessory.context as HiotAccessoryContext;
  }

  private notResponding(): Error {
    const { HapStatusError, HAPStatus } = this.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  updateState(res: DeviceResponse): void {
    const { Characteristic } = this.api.hap;
    const ctx = this.context();
    const power = res.operation?.[0]?.power;
    if (power === undefined) {
      // Empirically every LGT getdevice response carries operation[0].power.
      // A missing field signals an abnormal response; surface it as
      // "Not Responding" rather than silently coercing to off.
      this.log.warn(`Light poll: power field missing for devicetypecd=${ctx.devicetypecd}`);
      this.service.updateCharacteristic(Characteristic.On, this.notResponding());
    } else {
      this.service.updateCharacteristic(Characteristic.On, power === 'on');
    }
    if (this.devicetypecd === 'LGD') {
      this.updateBrightness(res.brightness?.[0]);
    }
  }

  private updateBrightness(state?: BrightnessState): void {
    const { Brightness } = this.api.hap.Characteristic;
    const min = parseBrightnessLevel(state?.minvalu);
    const max = parseBrightnessLevel(state?.maxvalu);
    const level = parseBrightnessLevel(state?.brightness);
    if (min === undefined || max === undefined || min >= max) {
      this.brightnessRange = undefined;
      this.service.updateCharacteristic(Brightness, this.notResponding());
      return;
    }

    this.brightnessRange = { min, max };
    if (level === undefined || level < min || level > max) {
      this.service.updateCharacteristic(Brightness, this.notResponding());
      return;
    }
    this.service.updateCharacteristic(Brightness, Math.round(((level - min) * 100) / (max - min)));
  }

  private async handleOnSet(value: CharacteristicValue): Promise<void> {
    await this.send({ resource: 'operation', attribute: 'power', value: value ? 'on' : 'off' });
  }

  private async handleBrightnessSet(value: CharacteristicValue): Promise<void> {
    if (
      !this.brightnessRange ||
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 100
    ) {
      throw this.notResponding();
    }
    const { min, max } = this.brightnessRange;
    const level = min + Math.round((value * (max - min)) / 100);
    await this.send({ resource: 'brightness', attribute: 'brightness', value: String(level) });
  }

  private async send(command: Omit<DeviceCommand, 'devicecd'>): Promise<void> {
    let result;
    try {
      result = await this.client.exeDeviceBatch([{ devicecd: this.devicecd, ...command }]);
    } catch (err) {
      this.log.warn(
        `Light ${command.attribute} write failed for devicetypecd=${this.devicetypecd}: ${(err as Error).message}`,
      );
      throw this.notResponding();
    }

    const fail = result.device?.[0]?.fail ?? 0;
    if (fail > 0) {
      this.log.warn(
        `Light ${command.attribute} write reported fail=${fail} for devicetypecd=${this.devicetypecd}`,
      );
      throw this.notResponding();
    }
  }
}
