import 'dart:async';
import 'package:logger/logger.dart';
import 'api_client.dart';
import '../models/portfolio.dart';

/// Service for fetching and managing portfolio data from the API.
class PortfolioService {
  static final PortfolioService instance = PortfolioService._internal();
  PortfolioService._internal();

  final Logger _logger = Logger();

  // Stream controllers for real-time updates
  final StreamController<PortfolioData> _portfolioController =
      StreamController<PortfolioData>.broadcast();
  final StreamController<List<Position>> _positionsController =
      StreamController<List<Position>>.broadcast();

  Stream<PortfolioData> get portfolioStream => _portfolioController.stream;
  Stream<List<Position>> get positionsStream => _positionsController.stream;

  Timer? _refreshTimer;
  bool _isRefreshing = false;

  /// Fetch portfolio assets from the API
  Future<PortfolioData> fetchPortfolioAssets({
    String exchange = 'all',
    double minValue = 0,
  }) async {
    try {
      final normalizedExchange = exchange.trim().toLowerCase();
      final response = await ApiClient.instance.getJson<Map<String, dynamic>>(
        '/api/portfolio/assets',
        queryParameters: {
          'exchange': normalizedExchange,
          if (minValue > 0) 'minValue': minValue.toString(),
        },
      );

      if (response.data == null) {
        throw Exception('No data received from portfolio API');
      }

      final data = response.data!;
      final portfolioData = PortfolioData.fromJson(data);

      // Emit to stream
      _portfolioController.add(portfolioData);

      return portfolioData;
    } catch (e, stackTrace) {
      _logger.e('Failed to fetch portfolio assets', error: e, stackTrace: stackTrace);
      rethrow;
    }
  }

  /// Fetch positions from the API
  Future<PositionsData> fetchPositions({
    String? exchange,
    String? symbol,
    String? side,
    double? minQuantity,
  }) async {
    try {
      final queryParams = <String, dynamic>{};
      if (exchange != null && exchange != 'all') {
        queryParams['exchange'] = exchange.trim().toLowerCase();
      }
      if (symbol != null) {
        queryParams['symbol'] = symbol;
      }
      if (side != null) {
        queryParams['side'] = side;
      }
      if (minQuantity != null) {
        queryParams['minQuantity'] = minQuantity.toString();
      }

      final response = await ApiClient.instance.getJson<Map<String, dynamic>>(
        '/api/portfolio/positions',
        queryParameters: queryParams.isNotEmpty ? queryParams : null,
      );

      if (response.data == null) {
        throw Exception('No data received from positions API');
      }

      final positionsData = PositionsData.fromJson(response.data!);

      // Emit to stream
      _positionsController.add(positionsData.positions);

      return positionsData;
    } catch (e, stackTrace) {
      _logger.e('Failed to fetch positions', error: e, stackTrace: stackTrace);
      rethrow;
    }
  }

  /// Fetch PnL analytics from the API
  Future<PnLData> fetchPnL({int? strategyId}) async {
    try {
      final queryParams = <String, dynamic>{};
      if (strategyId != null) {
        queryParams['strategyId'] = strategyId.toString();
      }

      final response = await ApiClient.instance.getJson<Map<String, dynamic>>(
        '/api/analytics/pnl',
        queryParameters: queryParams.isNotEmpty ? queryParams : null,
      );

      if (response.data == null) {
        throw Exception('No data received from PnL API');
      }

      return PnLData.fromJson(response.data!['pnl'] ?? {});
    } catch (e, stackTrace) {
      _logger.e('Failed to fetch PnL', error: e, stackTrace: stackTrace);
      rethrow;
    }
  }

  /// Fetch account analytics summary (balance change, equity, positions)
  Future<AccountSummary> fetchAccountSummary({
    String exchange = 'all',
    String period = '30d',
  }) async {
    try {
      final queryParams = <String, dynamic>{
        'period': period,
        if (exchange != 'all') 'exchange': exchange.trim().toLowerCase(),
      };

      final response = await ApiClient.instance.getJson<Map<String, dynamic>>(
        '/api/analytics/account',
        queryParameters: queryParams,
      );

      if (response.data == null) {
        throw Exception('No data received from account analytics API');
      }

      return AccountSummary.fromJson(response.data!['summary'] ?? {});
    } catch (e, stackTrace) {
      _logger.e(
        'Failed to fetch account analytics summary',
        error: e,
        stackTrace: stackTrace,
      );
      rethrow;
    }
  }

  /// Fetch P&L chart data (bar chart: hour / day / month granularity).
  /// P&L excludes the impact of deposits and withdrawals.
  Future<List<Map<String, dynamic>>> fetchPnlChartData({
    String exchange = 'all',
    String granularity = 'day',
  }) async {
    try {
      final response = await ApiClient.instance.getJson<Map<String, dynamic>>(
        '/api/analytics/pnl-chart',
        queryParameters: {
          'granularity': granularity,
          if (exchange != 'all') 'exchange': exchange.trim().toLowerCase(),
        },
      );

      if (response.data == null) {
        throw Exception('No data received from P&L chart API');
      }

      final raw = response.data!['chartData'];
      if (raw is List) {
        return raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
      }
      return [];
    } catch (e, stackTrace) {
      _logger.e('Failed to fetch P&L chart data', error: e, stackTrace: stackTrace);
      rethrow;
    }
  }

  /// Fetch balance chart data (time-series per exchange)
  Future<List<Map<String, dynamic>>> fetchBalanceChartData({
    String exchange = 'all',
    String period = '30d',
  }) async {
    try {
      final queryParams = <String, dynamic>{
        'period': period,
        if (exchange != 'all') 'exchange': exchange.trim().toLowerCase(),
      };

      final response = await ApiClient.instance.getJson<Map<String, dynamic>>(
        '/api/analytics/account',
        queryParameters: queryParams,
      );

      if (response.data == null) {
        throw Exception('No data received from account analytics API');
      }

      final raw = response.data!['chartData'];
      if (raw is List) {
        return raw.map((e) => Map<String, dynamic>.from(e as Map)).toList();
      }
      return [];
    } catch (e, stackTrace) {
      _logger.e('Failed to fetch balance chart data', error: e, stackTrace: stackTrace);
      rethrow;
    }
  }

  /// Fetch complete portfolio overview (assets, positions, PnL)
  Future<PortfolioOverview> fetchPortfolioOverview({
    String exchange = 'all',
  }) async {
    try {
      // Fetch all data in parallel
      final results = await Future.wait([
        fetchPortfolioAssets(exchange: exchange),
        fetchPositions(exchange: exchange),
        fetchPnL(),
      ]);

      return PortfolioOverview(
        portfolio: results[0] as PortfolioData,
        positions: results[1] as PositionsData,
        pnl: results[2] as PnLData,
        lastUpdated: DateTime.now(),
      );
    } catch (e, stackTrace) {
      _logger.e('Failed to fetch portfolio overview', error: e, stackTrace: stackTrace);
      rethrow;
    }
  }

  /// Fetch margin limits (max addable / max reducible / current margin)
  /// for a single position. Mirrors web's GET
  /// /api/portfolio/positions/[id]/margin.
  Future<PositionMarginLimits> fetchPositionMarginLimits(String positionId) async {
    try {
      final response = await ApiClient.instance.getJson<Map<String, dynamic>>(
        '/api/portfolio/positions/$positionId/margin',
      );

      if (response.data == null) {
        throw Exception('No data received from margin limits API');
      }

      return PositionMarginLimits.fromJson(response.data!);
    } catch (e, stackTrace) {
      _logger.e(
        'Failed to fetch position margin limits',
        error: e,
        stackTrace: stackTrace,
      );
      rethrow;
    }
  }

  /// Adjust (increase or reduce) the isolated margin of a position.
  /// Mirrors web's POST /api/portfolio/positions/[id]/margin.
  Future<Map<String, dynamic>> adjustPositionMargin({
    required String positionId,
    required String type, // 'add' | 'reduce'
    required String amount,
  }) async {
    try {
      final response = await ApiClient.instance.postJson<Map<String, dynamic>>(
        '/api/portfolio/positions/$positionId/margin',
        data: {
          'type': type,
          'amount': amount,
        },
      );

      if (response.data == null) {
        throw Exception('No data received from margin adjust API');
      }

      return response.data!;
    } catch (e, stackTrace) {
      _logger.e(
        'Failed to adjust position margin',
        error: e,
        stackTrace: stackTrace,
      );
      rethrow;
    }
  }

  /// Start auto-refresh (every 30 seconds)
  void startAutoRefresh({
    Duration interval = const Duration(seconds: 30),
    String exchange = 'all',
  }) {
    stopAutoRefresh();
    _refreshTimer = Timer.periodic(interval, (_) async {
      if (!_isRefreshing) {
        _isRefreshing = true;
        try {
          await fetchPortfolioAssets(exchange: exchange);
          await fetchPositions(exchange: exchange);
        } finally {
          _isRefreshing = false;
        }
      }
    });
  }

  /// Stop auto-refresh
  void stopAutoRefresh() {
    _refreshTimer?.cancel();
    _refreshTimer = null;
  }

  /// Dispose resources
  void dispose() {
    stopAutoRefresh();
    _portfolioController.close();
    _positionsController.close();
  }
}
