import 'package:dio/dio.dart';
import '../models/strategy.dart';
import '../models/strategy_config.dart';
import 'api_client.dart';

/// Service for managing trading strategies
class StrategyService {
  StrategyService._internal();
  static final StrategyService instance = StrategyService._internal();

  final ApiClient _apiClient = ApiClient.instance;

  /// Fetch all strategies
  Future<List<Strategy>> getStrategies({
    String? status,
    String? exchange,
  }) async {
    try {
      final Map<String, dynamic> queryParams = {};
      if (status != null) queryParams['status'] = status;
      if (exchange != null) queryParams['exchange'] = exchange;

      final Response response = await _apiClient.getJson(
        '/api/strategies',
        queryParameters: queryParams.isNotEmpty ? queryParams : null,
      );

      if (response.statusCode == 200) {
        if (response.data is Map<String, dynamic>) {
          final data = response.data as Map<String, dynamic>;
          final strategiesList = data['strategies'] as List?;
          if (strategiesList != null) {
            return strategiesList
                .map((json) => Strategy.fromJson(json as Map<String, dynamic>))
                .toList();
          }
        } else if (response.data is List) {
          return (response.data as List)
              .map((json) => Strategy.fromJson(json as Map<String, dynamic>))
              .toList();
        }
      }
      return [];
    } catch (e) {
      rethrow;
    }
  }

  /// Get a single strategy by ID
  Future<Strategy?> getStrategy(int id) async {
    try {
      final Response response = await _apiClient.getJson('/api/strategies/$id');
      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final data = response.data as Map<String, dynamic>;
        if (data.containsKey('strategy') &&
            data['strategy'] is Map<String, dynamic>) {
          return Strategy.fromJson(data['strategy']);
        }
        return Strategy.fromJson(data);
      }
      return null;
    } catch (e) {
      rethrow;
    }
  }

  /// Get a single strategy by ID along with position summary and rebuilt performance
  Future<
    ({
      Strategy? strategy,
      StrategyPositionSummary? positionSummary,
      RebuiltPerformance? rebuiltPerformance,
    })
  >
  getStrategyDetail(int id) async {
    try {
      final Response response = await _apiClient.getJson('/api/strategies/$id');

      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final data = response.data as Map<String, dynamic>;
        Strategy? strategy;
        StrategyPositionSummary? positionSummary;
        RebuiltPerformance? rebuiltPerformance;

        if (data.containsKey('strategy') &&
            data['strategy'] is Map<String, dynamic>) {
          strategy = Strategy.fromJson(
            data['strategy'] as Map<String, dynamic>,
          );
        } else {
          strategy = Strategy.fromJson(data);
        }

        if (data.containsKey('positionSummary') &&
            data['positionSummary'] is Map<String, dynamic>) {
          positionSummary = StrategyPositionSummary.fromJson(
            data['positionSummary'] as Map<String, dynamic>,
          );
        }

        if (data.containsKey('rebuiltPerformance') &&
            data['rebuiltPerformance'] is Map<String, dynamic>) {
          rebuiltPerformance = RebuiltPerformance.fromJson(
            data['rebuiltPerformance'] as Map<String, dynamic>,
          );
        }

        return (
          strategy: strategy,
          positionSummary: positionSummary,
          rebuiltPerformance: rebuiltPerformance,
        );
      }
      return (strategy: null, positionSummary: null, rebuiltPerformance: null);
    } catch (e) {
      rethrow;
    }
  }

  /// Get PnL data for strategies
  Future<List<StrategyPnL>> getStrategiesPnL() async {
    try {
      final Response response = await _apiClient.getJson('/api/analytics/pnl');
      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final data = response.data as Map<String, dynamic>;
        final pnlData = data['pnl'] as Map<String, dynamic>?;
        final strategies = pnlData?['strategies'] as List?;
        if (strategies != null) {
          return strategies
              .map((json) => StrategyPnL.fromJson(json as Map<String, dynamic>))
              .toList();
        }
      }
      return [];
    } catch (e) {
      return [];
    }
  }

  /// Get PnL data for a specific strategy
  Future<StrategyPnL?> getStrategyPnL(int strategyId) async {
    try {
      final Response response = await _apiClient.getJson(
        '/api/analytics/pnl',
        queryParameters: {'strategyId': strategyId},
      );
      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final data = response.data as Map<String, dynamic>;
        final pnlData = data['pnl'];
        if (pnlData is Map<String, dynamic>) {
          if (!pnlData.containsKey('strategyId')) {
            pnlData['strategyId'] = strategyId;
          }
          if (!pnlData.containsKey('strategyName')) {
            pnlData['strategyName'] = 'Strategy $strategyId';
          }
          return StrategyPnL.fromJson(pnlData);
        }
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /// Fetch strategy type configurations (incl. dynamic parameter definitions
  /// and subscription/initial-data requirements) for building the create form.
  Future<List<StrategyConfigInfo>> getStrategyConfigs() async {
    try {
      final Response response = await _apiClient.getJson(
        '/api/strategies/config',
      );
      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final data = response.data as Map<String, dynamic>;
        final strategies = data['strategies'] as List?;
        if (strategies != null) {
          return strategies
              .whereType<Map<String, dynamic>>()
              .map((json) => StrategyConfigInfo.fromJson(json))
              .where((c) => c.type.isNotEmpty)
              .toList();
        }
      }
      return [];
    } catch (e) {
      return [];
    }
  }

  /// Check if strategy name is available
  Future<bool?> checkNameAvailable(String name, {int? excludeId}) async {
    try {
      final Response response = await _apiClient.getJson(
        '/api/strategies/check-name',
        queryParameters: {
          'name': name,
          if (excludeId != null) 'excludeId': excludeId,
        },
      );
      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final data = response.data as Map<String, dynamic>;
        return data['available'] as bool?;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /// Fetch market tickers for symbol picker
  Future<List<Map<String, dynamic>>> getMarketTickers() async {
    try {
      final Response response = await _apiClient.getJson('/api/tickers');
      if (response.statusCode == 200 && response.data is List) {
        return (response.data as List)
            .whereType<Map<String, dynamic>>()
            .toList();
      }
      return [];
    } catch (e) {
      return [];
    }
  }

  /// Fetch active trading pairs from the iTrade API for the symbol picker.
  Future<List<Map<String, dynamic>>> getTradingPairs() async {
    try {
      final Response response = await _apiClient.getJson('/api/trading-pairs');
      if (response.statusCode == 200 && response.data is List) {
        return (response.data as List)
            .whereType<Map<String, dynamic>>()
            .toList();
      }
      return [];
    } catch (e) {
      return [];
    }
  }

  /// Clone an existing strategy (same convention across web/mobile).
  ///
  /// Creates a new strategy with the same configuration as [id]; name is
  /// `{originalName}_copy`, status STOPPED. Returns the cloned [Strategy] or
  /// null on failure (e.g. a strategy named `{name}_copy` already exists).
  Future<Strategy?> cloneStrategy(int id) async {
    try {
      final Response response =
          await _apiClient.postJson('/api/strategies/$id/clone');
      if (response.statusCode == 201 && response.data is Map<String, dynamic>) {
        final data = response.data as Map<String, dynamic>;
        if (data['strategy'] is Map<String, dynamic>) {
          return Strategy.fromJson(data['strategy'] as Map<String, dynamic>);
        }
      }
      return null;
    } catch (e) {
      rethrow;
    }
  }

  /// Update strategy status
  Future<Strategy?> updateStrategyStatus(int id, String status) async {
    try {
      final Response response = await _apiClient.postJson(
        '/api/strategies/$id/status',
        data: {'status': status},
      );
      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        return Strategy.fromJson(
          response.data['strategy'] as Map<String, dynamic>,
        );
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /// Create a new strategy
  Future<Strategy?> createStrategy({
    required String name,
    required String type,
    required String symbol,
    String? description,
    String? exchange,
    Map<String, dynamic>? parameters,
    Map<String, dynamic>? initialDataConfig,
    Map<String, dynamic>? subscription,
    Map<String, dynamic>? profitAlert,
  }) async {
    try {
      final Response response = await _apiClient.postJson(
        '/api/strategies',
        data: {
          'name': name,
          'description': description,
          'type': type,
          'exchange': exchange,
          'symbol': symbol,
          'parameters': parameters,
          'initialDataConfig': initialDataConfig,
          'subscription': subscription,
          'profitAlert': profitAlert,
        },
      );
      if (response.statusCode == 201 && response.data is Map<String, dynamic>) {
        final data = response.data as Map<String, dynamic>;
        if (data['strategy'] is Map<String, dynamic>) {
          return Strategy.fromJson(data['strategy'] as Map<String, dynamic>);
        }
      }
      return null;
    } catch (e) {
      rethrow;
    }
  }

  /// Update an existing strategy (PATCH)
  Future<Strategy?> updateStrategy({
    required int id,
    String? name,
    String? type,
    String? symbol,
    String? description,
    String? exchange,
    Map<String, dynamic>? parameters,
    Map<String, dynamic>? initialDataConfig,
    Map<String, dynamic>? subscription,
    // When true, profitAlert is sent even if null (null clears the alert).
    bool updateProfitAlert = false,
    Map<String, dynamic>? profitAlert,
  }) async {
    try {
      final Map<String, dynamic> data = {};
      if (name != null) data['name'] = name;
      if (type != null) data['type'] = type;
      if (symbol != null) data['symbol'] = symbol;
      if (description != null) data['description'] = description;
      if (exchange != null) data['exchange'] = exchange;
      if (parameters != null) data['parameters'] = parameters;
      if (initialDataConfig != null)
        data['initialDataConfig'] = initialDataConfig;
      if (subscription != null) data['subscription'] = subscription;
      if (updateProfitAlert) data['profitAlert'] = profitAlert;

      final Response response = await _apiClient.dio.patch(
        '/api/strategies/$id',
        data: data,
      );
      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final responseData = response.data as Map<String, dynamic>;
        if (responseData['strategy'] is Map<String, dynamic>) {
          return Strategy.fromJson(
            responseData['strategy'] as Map<String, dynamic>,
          );
        }
        return Strategy.fromJson(responseData);
      }
      return null;
    } catch (e) {
      rethrow;
    }
  }

  /// Delete a strategy
  Future<bool> deleteStrategy(int id) async {
    try {
      final Response response = await _apiClient.dio.delete(
        '/api/strategies/$id',
      );
      return response.statusCode == 200 && response.data['success'] == true;
    } catch (e) {
      return false;
    }
  }

  /// Fetch analytics data for all strategies
  Future<Map<String, dynamic>> getAnalytics({int limit = 50}) async {
    try {
      final Response response = await _apiClient.getJson(
        '/api/analytics/strategies',
        queryParameters: {'limit': limit.toString()},
      );
      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        return response.data as Map<String, dynamic>;
      }
      return {
        'summary': {},
        'topPerformers': [],
        'byExchange': [],
        'bySymbol': [],
        'allStrategies': [],
      };
    } catch (e) {
      return {
        'summary': {},
        'topPerformers': [],
        'byExchange': [],
        'bySymbol': [],
        'allStrategies': [],
      };
    }
  }
}
