/**
 * VoltGrid Physics & BMS Engine
 * Модуль чистої бізнес-логіки розрахунку автономного живлення (без прив'язки до DOM).
 */
(function (root) {
  'use strict';

  const SCHEDULE_PRESETS = {
    '4/2': { off: 4, on: 2 },
    '6/3': { off: 6, on: 3 },
    '12h': { off: 12, on: 12 }
  };

  /**
   * 1. Корисна ємність батареї (Вт·год) з урахуванням DoD та ККД інвертора:
   * E_usable = E_nom * DoD * efficiency
   */
  function calculateUsableCapacityWh(system) {
    if (!system || typeof system.capacityWh !== 'number' || system.capacityWh <= 0) {
      return 0;
    }
    const dod = typeof system.dod === 'number' ? system.dod : 0.9;
    const efficiency = typeof system.efficiency === 'number' ? system.efficiency : 0.9;
    return system.capacityWh * dod * efficiency;
  }

  /**
   * 2. Розрахунок номінального та пікового пускового навантаження (Вт).
   * Граничний випадок: якщо увімкнено 0 приладів, повертає нулі.
   */
  function calculateLoadMetrics(appliances = []) {
    const active = appliances.filter((app) => app && app.enabled);

    if (active.length === 0) {
      return {
        activeCount: 0,
        criticalWatts: 0,
        comfortWatts: 0,
        continuousWatts: 0,
        peakSurgeWatts: 0
      };
    }

    const criticalWatts = active
      .filter((app) => app.group === 'critical')
      .reduce((sum, app) => sum + (Number(app.nominalWatts) || 0), 0);

    const comfortWatts = active
      .filter((app) => app.group === 'comfort')
      .reduce((sum, app) => sum + (Number(app.nominalWatts) || 0), 0);

    const continuousWatts = criticalWatts + comfortWatts;

    // Найгірший сценарій пуску: старт приладу з найбільшим пусковим стрибком на фоні решти увімкнених
    const peakSurgeWatts = Math.max(
      ...active.map((target) => {
        const nom = Number(target.nominalWatts) || 0;
        const surge = Number(target.surgeWatts) || nom;
        return continuousWatts - nom + surge;
      })
    );

    return {
      activeCount: active.length,
      criticalWatts,
      comfortWatts,
      continuousWatts,
      peakSurgeWatts
    };
  }

  /**
   * 3. Розрахунок часу відновлення заряду батареї (год).
   */
  function calculateChargeTimeHours(drainedWh, maxChargeWatts, chargeEfficiency = 0.92) {
    if (drainedWh <= 0 || !maxChargeWatts || maxChargeWatts <= 0) {
      return 0;
    }
    return drainedWh / (maxChargeWatts * chargeEfficiency);
  }

  /**
   * 4. Формування інженерних попереджень BMS для граничних випадків.
   */
  function evaluateBmsAlerts({ metrics, system, chargeHours, gridOnWindow, minSoc }) {
    const alerts = [];

    if (!system || metrics.activeCount === 0) {
      return alerts;
    }

    if (metrics.peakSurgeWatts > system.surgeWatts) {
      alerts.push(`Пік ${metrics.peakSurgeWatts} Вт > ліміту інвертора ${system.surgeWatts} Вт`);
    } else if (metrics.continuousWatts > system.nominalWatts) {
      alerts.push(`Навантаження ${metrics.continuousWatts} Вт > номіналу ${system.nominalWatts} Вт`);
    }

    if (chargeHours > gridOnWindow) {
      alerts.push(`Недозаряд: потрібно ${chargeHours.toFixed(1)} год при вікні ${gridOnWindow} год`);
    }

    if (minSoc === 0) {
      alerts.push('Критичний розряд у 0%: ємності не вистачає на цикл блекауту');
    }

    return alerts;
  }

  /**
   * 5. Головна функція погодинної симуляції розряду/заряду батареї (SoC %).
   * Приймає об'єкт батареї та масив приладів; повертає масив SoC (%) та масив попереджень.
   */
  function simulateBattery24h({
    system,
    appliances = [],
    schedule = '4/2',
    cutoffPercent = 25,
    masterOn = true,
    durationHours = 24
  }) {
    const scheduleConfig = SCHEDULE_PRESETS[schedule] || SCHEDULE_PRESETS['4/2'];
    const usableCapacityWh = calculateUsableCapacityWh(system);

    if (!masterOn || usableCapacityWh <= 0) {
      return {
        sys: system,
        continuousWatts: 0,
        peakSurgeWatts: 0,
        criticalWatts: 0,
        comfortWatts: 0,
        chargeHours: 0,
        gridOnWindow: scheduleConfig.on,
        alerts: [],
        comfortShedTriggered: false,
        hourlySoc: Array(durationHours + 1).fill(100),
        minSoc: 100,
        endSoc: 100
      };
    }

    const metrics = calculateLoadMetrics(appliances);
    const activeApps = appliances.filter((app) => app && app.enabled);
    const hasComfortApps = activeApps.some((app) => app.group === 'comfort');

    let remainingWh = usableCapacityWh;
    const hourlySoc = [100];
    let comfortShedTriggered = false;
    let maxBlackoutDrainWh = 0;
    let currentBlackoutDrainWh = 0;

    for (let hour = 0; hour < durationHours; hour++) {
      const cycleLen = scheduleConfig.off + scheduleConfig.on;
      const isBlackout = (hour % cycleLen) < scheduleConfig.off;

      if (isBlackout) {
        const currentSoc = (remainingWh / usableCapacityWh) * 100;
        const isShed = currentSoc <= cutoffPercent;

        if (isShed && hasComfortApps) {
          comfortShedTriggered = true;
        }

        let hourDrawWh = 0;
        for (const app of activeApps) {
          if (isShed && app.group === 'comfort') continue;
          const duty = typeof app.dutyCycle === 'number' ? app.dutyCycle : 1;
          const hoursPerDay = typeof app.hours === 'number' ? app.hours : 24;
          const effectiveFactor = duty * (Math.min(24, Math.max(0, hoursPerDay)) / 24);
          hourDrawWh += (Number(app.nominalWatts) || 0) * effectiveFactor;
        }

        // Захист від від'ємного заряду (нижня межа — 0 Вт·год)
        remainingWh = Math.max(0, remainingWh - hourDrawWh);
        currentBlackoutDrainWh += hourDrawWh;
        if (currentBlackoutDrainWh > maxBlackoutDrainWh) {
          maxBlackoutDrainWh = currentBlackoutDrainWh;
        }
      } else {
        currentBlackoutDrainWh = 0;
        const chargePerHourWh = (Number(system.maxChargeWatts) || 0) * 0.92;
        remainingWh = Math.min(usableCapacityWh, remainingWh + chargePerHourWh);
      }

      const socPercent = Math.round((remainingWh / usableCapacityWh) * 100);
      hourlySoc.push(Math.min(100, Math.max(0, socPercent)));
    }

    const chargeHours = calculateChargeTimeHours(maxBlackoutDrainWh, system.maxChargeWatts, 0.92);
    const minSoc = Math.min(...hourlySoc);
    const endSoc = hourlySoc[hourlySoc.length - 1];

    const alerts = evaluateBmsAlerts({
      metrics,
      system,
      chargeHours,
      gridOnWindow: scheduleConfig.on,
      minSoc
    });

    return {
      sys: system,
      continuousWatts: metrics.continuousWatts,
      peakSurgeWatts: metrics.peakSurgeWatts,
      criticalWatts: metrics.criticalWatts,
      comfortWatts: metrics.comfortWatts,
      chargeHours,
      gridOnWindow: scheduleConfig.on,
      alerts,
      comfortShedTriggered,
      hourlySoc,
      minSoc,
      endSoc
    };
  }

  const VoltGridPhysics = {
    SCHEDULE_PRESETS,
    calculateUsableCapacityWh,
    calculateLoadMetrics,
    calculateChargeTimeHours,
    evaluateBmsAlerts,
    simulateBattery24h
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = VoltGridPhysics;
  } else {
    root.VoltGridPhysics = VoltGridPhysics;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);