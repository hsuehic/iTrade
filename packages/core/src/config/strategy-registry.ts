export interface StrategyParameterDefinition {
  name: string;
  type: 'number' | 'string' | 'boolean' | 'object' | 'date' | 'enum' | 'range' | 'color';
  description: string;
  defaultValue: string | number | boolean | object;
  required?: boolean;
  min?: number;
  max?: number;
  step?: number; // For range/number input step
  validation?: {
    pattern?: string;
    options?: string[]; // For enum/dropdown
  };
  unit?: string; // Display unit (e.g., 'ms', '%', 'px')
}

export interface StrategyConfig {
  /** 策略类型标识 */
  type: StrategyTypeKey;
  /** 策略显示名称 */
  name: string;
  /** 策略描述 */
  description: string;
  /** 策略图标或标识符 */
  icon?: string;
  /** 是否已实现 */
  implemented: boolean;
  /** 策略分类 */
  category: 'trend' | 'momentum' | 'volatility' | 'custom';
  /** 默认参数配置 */
  defaultParameters: Record<string, unknown>;
  /** 参数定义（用于UI生成和验证） */
  parameterDefinitions: StrategyParameterDefinition[];
  /** 策略说明文档 */
  documentation?: {
    overview: string;
    parameters: string;
    signals: string;
    riskFactors: string[];
  };
}

/**
 * 策略注册表 - 集中管理所有策略类型和配置
 *
 * 添加新策略时只需要在这里配置，系统会自动同步到前端、后端和console应用
 */

// Strategy class names - only implemented strategies
export type StrategyTypeKey =
  | 'MovingAverageStrategy'
  | 'MovingWindowGridsStrategy'
  | 'HammerChannelStrategy';

/**
 * 🎯 策略注册表 - 所有策略的中央配置
 *
 * 当需要添加新策略时，只需要在这里添加配置即可
 */
export const STRATEGY_REGISTRY: Record<StrategyTypeKey, StrategyConfig> = {
  MovingAverageStrategy: {
    type: 'MovingAverageStrategy',
    name: 'Moving Average Crossover',
    description: 'Classic trend-following strategy using two moving averages',
    icon: '📈',
    implemented: true, // 🔄 实际实现状态由 @itrade/strategies 包动态确定
    category: 'trend',
    defaultParameters: {
      fastPeriod: 12,
      slowPeriod: 26,
      threshold: 0.001,
      subscription: {
        ticker: true,
        klines: true,
        method: 'rest',
      },
    },
    parameterDefinitions: [
      {
        name: 'fastPeriod',
        type: 'number',
        description: 'Fast moving average period (number of candles)',
        defaultValue: 12,
        required: true,
        min: 2,
        max: 100,
      },
      {
        name: 'slowPeriod',
        type: 'number',
        description: 'Slow moving average period (number of candles)',
        defaultValue: 26,
        required: true,
        min: 3,
        max: 200,
      },
      {
        name: 'threshold',
        type: 'number',
        description: 'Minimum crossover threshold (0.001 = 0.1%)',
        defaultValue: 0.001,
        required: false,
        min: 0,
        max: 0.1,
      },
    ],
    documentation: {
      overview:
        'Uses two moving averages to identify trend changes. Generates buy signals when fast MA crosses above slow MA, and sell signals when fast MA crosses below slow MA.',
      parameters:
        'FastPeriod should be smaller than slowPeriod. Common combinations: 5/20, 10/30, 12/26.',
      signals:
        'BUY: Fast MA > Slow MA with sufficient threshold. SELL: Fast MA < Slow MA.',
      riskFactors: [
        'Lagging indicator - may enter trades late',
        'Poor performance in sideways markets',
        'Prone to false signals in choppy conditions',
      ],
    },
  },

  MovingWindowGridsStrategy: {
    type: 'MovingWindowGridsStrategy',
    name: 'Moving Window Grids',
    description: 'Window-based grids strategy',
    icon: '📊',
    implemented: true,
    category: 'volatility',
    defaultParameters: {
      windowSize: 20,
      stdDev: 2,
      subscription: {
        ticker: true,
        klines: true,
        method: 'rest',
      },
    },
    parameterDefinitions: [
      {
        name: 'period',
        type: 'enum',
        description: 'Grid candlestick period',
        defaultValue: '15m',
        required: true,
        validation: {
          options: ['1m', '5m', '15m', '30m', '1h', '6h', '1d'],
        },
      },
      {
        name: 'stdDev',
        type: 'number',
        description: 'Standard deviation multiplier for bands',
        defaultValue: 2,
        required: true,
        min: 1,
        max: 4,
      },
    ],
    documentation: {
      overview:
        'Uses volatility bands around a moving average to identify overbought/oversold conditions.',
      parameters: 'Standard settings: 20-period MA with 2 standard deviations.',
      signals: 'BUY: Price touches lower band. SELL: Price touches upper band.',
      riskFactors: [
        'Assumes mean reversion behavior',
        'May fail during strong breakout moves',
      ],
    },
  },

  HammerChannelStrategy: {
    type: 'HammerChannelStrategy',
    name: 'Hammer Channel Strategy',
    description:
      'Identifies hammer candlestick patterns and generates signals based on channel position',
    icon: '🔨',
    implemented: true,
    category: 'momentum',
    defaultParameters: {
      windowSize: 15,
      lowerShadowToBody: 2,
      upperShadowToBody: 0.3,
      bodyToRange: 0.35,
      highThreshold: 0.9,
      lowThreshold: 0.1,
      subscription: {
        ticker: false,
        klines: { '15m': true },
        method: 'websocket',
      },
      initialData: {
        klines: { '15m': 20 },
      },
    },
    parameterDefinitions: [
      {
        name: 'windowSize',
        type: 'number',
        description: 'Number of candles to analyze for channel calculation',
        defaultValue: 15,
        required: true,
        min: 5,
        max: 100,
      },
      {
        name: 'lowerShadowToBody',
        type: 'number',
        description: 'Minimum ratio of lower shadow to body for hammer detection',
        defaultValue: 2,
        required: true,
        min: 1,
        max: 5,
        step: 0.1,
      },
      {
        name: 'upperShadowToBody',
        type: 'number',
        description: 'Maximum ratio of upper shadow to body for hammer detection',
        defaultValue: 0.3,
        required: true,
        min: 0,
        max: 1,
        step: 0.05,
      },
      {
        name: 'bodyToRange',
        type: 'number',
        description: 'Maximum ratio of body to total range for hammer detection',
        defaultValue: 0.35,
        required: true,
        min: 0.1,
        max: 0.5,
        step: 0.05,
      },
      {
        name: 'highThreshold',
        type: 'range',
        description: 'High channel threshold for sell signals (0-1)',
        defaultValue: 0.9,
        required: true,
        min: 0.5,
        max: 1,
        step: 0.05,
        unit: '',
      },
      {
        name: 'lowThreshold',
        type: 'range',
        description: 'Low channel threshold for buy signals (0-1)',
        defaultValue: 0.1,
        required: true,
        min: 0,
        max: 0.5,
        step: 0.05,
        unit: '',
      },
    ],
    documentation: {
      overview:
        'Detects hammer candlestick patterns and evaluates their position within a recent price channel. Generates buy signals for bearish hammers at channel lows (reversal up) and sell signals for bullish hammers at channel highs (reversal down).',
      parameters:
        'windowSize determines the lookback period. Hammer detection uses three ratios: lowerShadowToBody (minimum 2x), upperShadowToBody (maximum 0.3x), and bodyToRange (maximum 0.35). Channel thresholds define extreme positions (default: low=0.1, high=0.9).',
      signals:
        'BUY: Bearish hammer (red candle) detected at or below lowThreshold position in channel. SELL: Bullish hammer (green candle) detected at or above highThreshold position in channel.',
      riskFactors: [
        'Hammer patterns can be subjective and context-dependent',
        'May generate false signals in strong trending markets',
        'Requires closed candles, causing delayed entry timing',
        'Channel position is relative to recent data, not absolute support/resistance',
      ],
    },
  },
};

/**
 * 🔧 辅助函数
 */

/**
 * 获取所有已实现的策略
 *
 * ⚠️ 注意：这个方法仅基于配置文件的 `implemented` 字段
 * 如果需要获取实际的实现状态，请使用 @itrade/strategies 包中的 `getImplementedStrategies()` 方法
 *
 * @deprecated 推荐使用 @itrade/strategies 包中的方法，它能提供真实的实现状态
 */
export function getImplementedStrategies(): StrategyConfig[] {
  return Object.values(STRATEGY_REGISTRY).filter((config) => config.implemented);
}

/** 获取所有策略类型 */
export function getAllStrategyTypes(): StrategyTypeKey[] {
  return Object.keys(STRATEGY_REGISTRY) as StrategyTypeKey[];
}

/** 根据类型获取策略配置 */
export function getStrategyConfig(type: StrategyTypeKey): StrategyConfig | undefined {
  return STRATEGY_REGISTRY[type];
}

/** 获取策略的默认参数 */
export function getStrategyDefaultParameters(
  type: StrategyTypeKey,
): Record<string, unknown> {
  return STRATEGY_REGISTRY[type]?.defaultParameters || {};
}

/** 验证策略类型是否有效 */
export function isValidStrategyType(type: string): type is StrategyTypeKey {
  return type in STRATEGY_REGISTRY;
}

/** 按分类获取策略 */
export function getStrategiesByCategory(
  category: StrategyConfig['category'],
): StrategyConfig[] {
  return Object.values(STRATEGY_REGISTRY).filter(
    (config) => config.category === category,
  );
}

/**
 * 🎯 类型导出
 *
 * 其他模块可以导入这些类型以确保类型安全
 */
// 注意：类型已在接口定义处导出，此处不需要重复导出

/**
 * 📝 使用说明
 *
 * 添加新策略的步骤：
 * 1. 在 STRATEGY_REGISTRY 中添加配置
 * 2. 实现策略类 (packages/strategies)
 * 3. 在 console/strategy-manager.ts 的工厂中注册
 * 4. 如需要，在 data-manager 的 StrategyType 枚举中添加
 *
 * 所有其他地方会自动使用新配置！
 */
