import 'package:dio/dio.dart';
import '../models/order.dart';
import 'api_client.dart';

/// Service for managing orders
class OrderService {
  OrderService._internal();
  static final OrderService instance = OrderService._internal();

  final ApiClient _apiClient = ApiClient.instance;

  /// Fetch orders with optional filters
  Future<List<Order>> getOrders({
    int? strategyId,
    String? symbol,
    String? exchange,
    String? status,
    String? side,
    String? type,
    DateTime? startDate,
    DateTime? endDate,
    int? page,
    int? pageSize,
    String? sortBy,
    String? sortOrder,
  }) async {
    try {
      final Map<String, dynamic> queryParams = {};
      if (strategyId != null) queryParams['strategyId'] = strategyId;
      if (symbol != null) queryParams['symbol'] = symbol;
      if (exchange != null && exchange != 'all')
        queryParams['exchange'] = exchange;
      if (status != null) queryParams['status'] = status;
      if (side != null) queryParams['side'] = side;
      if (type != null) queryParams['type'] = type;
      if (startDate != null) {
        queryParams['startDate'] = startDate.toIso8601String();
      }
      if (endDate != null) {
        queryParams['endDate'] = endDate.toIso8601String();
      }
      if (page != null) queryParams['page'] = page;
      if (pageSize != null) queryParams['pageSize'] = pageSize;
      if (sortBy != null) queryParams['sortBy'] = sortBy;
      if (sortOrder != null) queryParams['sortOrder'] = sortOrder;

      final Response response = await _apiClient.getJson(
        '/api/orders',
        queryParameters: queryParams.isNotEmpty ? queryParams : null,
      );

      if (response.statusCode == 200) {
        // API returns { orders: [...] }, not directly [...]
        if (response.data is Map<String, dynamic>) {
          final ordersData = response.data['orders'];
          if (ordersData is List) {
            try {
              final orders = ordersData
                  .map((json) => Order.fromJson(json as Map<String, dynamic>))
                  .toList();
              return orders;
            } catch (parseError) {
              rethrow;
            }
          }
        }
        // Fallback: if data is directly a list (for backwards compatibility)
        else if (response.data is List) {
          return (response.data as List)
              .map((json) => Order.fromJson(json as Map<String, dynamic>))
              .toList();
        }
      }
      return [];
    } catch (e) {
      // Return empty list on error
      return [];
    }
  }

  /// Fetch paginated orders
  Future<PaginatedOrders?> getPaginatedOrders({
    int? strategyId,
    String? symbol,
    String? search,
    String? exchange,
    String? status,
    String? side,
    String? type,
    DateTime? startDate,
    DateTime? endDate,
    int? page,
    int? pageSize,
    String? sortBy,
    String? sortOrder,
  }) async {
    try {
      final Map<String, dynamic> queryParams = {};
      if (strategyId != null) queryParams['strategyId'] = strategyId;
      if (symbol != null) queryParams['symbol'] = symbol;
      if (search != null) queryParams['search'] = search;
      if (exchange != null && exchange != 'all')
        queryParams['exchange'] = exchange;
      if (status != null) queryParams['status'] = status;
      if (side != null) queryParams['side'] = side;
      if (type != null) queryParams['type'] = type;
      if (startDate != null) {
        queryParams['startDate'] = startDate.toIso8601String();
      }
      if (endDate != null) {
        queryParams['endDate'] = endDate.toIso8601String();
      }
      if (page != null) queryParams['page'] = page;
      if (pageSize != null) queryParams['pageSize'] = pageSize;
      if (sortBy != null) queryParams['sortBy'] = sortBy;
      if (sortOrder != null) queryParams['sortOrder'] = sortOrder;

      final Response response = await _apiClient.getJson(
        '/api/orders',
        queryParameters: queryParams.isNotEmpty ? queryParams : null,
      );

      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        return PaginatedOrders.fromJson(response.data as Map<String, dynamic>);
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /// Get a single order by ID
  Future<Order?> getOrder(String id) async {
    try {
      final Response response = await _apiClient.getJson('/api/orders/$id');

      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        return Order.fromJson(response.data as Map<String, dynamic>);
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /// Place a manual order
  Future<Order?> placeOrder({
    required String exchange,
    required String symbol,
    required String side,
    required String type,
    required double quantity,
    double? price,
    String? tradeMode,
    int? leverage,
    String? positionAction,
  }) async {
    try {
      final trimmedSymbol = symbol.trim();
      if (trimmedSymbol.isEmpty) {
        throw Exception('Symbol is required');
      }
      if (quantity <= 0) {
        throw Exception('Quantity must be a positive number');
      }

      final upperType = type.trim().toUpperCase();
      final normalizedPrice = upperType == 'LIMIT' ? price : null;
      if (upperType == 'LIMIT' &&
          (normalizedPrice == null || normalizedPrice <= 0)) {
        throw Exception('Price must be a positive number for limit orders');
      }

      final Response response = await _apiClient.postJson(
        '/api/orders',
        data: {
          'exchange': exchange.trim(),
          'symbol': trimmedSymbol.toUpperCase(),
          'side': side.trim().toUpperCase(),
          'type': upperType,
          'quantity': quantity.toString(),
          if (normalizedPrice != null) 'price': normalizedPrice.toString(),
          if (tradeMode != null && tradeMode.trim().isNotEmpty)
            'tradeMode': tradeMode.trim(),
          if (leverage != null) 'leverage': leverage,
          if (positionAction != null && positionAction.trim().isNotEmpty)
            'positionAction': positionAction.trim().toUpperCase(),
        },
      );

      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final orderData = response.data['order'];
        if (orderData is Map<String, dynamic>) {
          return Order.fromJson(orderData);
        }
      }
      throw Exception(
        'Failed to place order (HTTP ${response.statusCode}): '
        '${response.data}',
      );
    } on DioException catch (e) {
      // Surface the real server error (e.g. "Insufficient balance",
      // "Exchange account not found or inactive", "Unauthorized") instead of
      // silently returning null, so the user can diagnose why the order failed.
      final message = _extractErrorMessage(e);
      throw Exception(
        message == null || message.isEmpty
            ? 'Failed to place order: ${e.message ?? 'request error'}'
            : message,
      );
    } catch (e) {
      throw Exception(
        'Failed to place order: ${e is Exception ? e.toString() : e}',
      );
    }
  }

  /// Pull the human-readable `error` (or message) out of a Dio error response.
  String? _extractErrorMessage(DioException e) {
    final data = e.response?.data;
    if (data is Map<String, dynamic>) {
      final value = data['error'] ?? data['message'] ?? data['msg'];
      if (value is String && value.isNotEmpty) {
        return value;
      }
    } else if (data is String && data.isNotEmpty) {
      return data;
    }
    return null;
  }

  /// Cancel an open order by ID
  Future<Order?> cancelOrder(String id) async {
    try {
      final Response response = await _apiClient.delete('/api/orders/$id');

      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final orderData = response.data['order'];
        if (orderData is Map<String, dynamic>) {
          return Order.fromJson(orderData);
        }
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /// Update an open order by ID (price/quantity)
  Future<Order?> updateOrder(
    String id, {
    double? quantity,
    double? price,
  }) async {
    try {
      final Map<String, dynamic> payload = {};
      if (quantity != null) payload['quantity'] = quantity.toString();
      if (price != null) payload['price'] = price.toString();

      final Response response = await _apiClient.putJson(
        '/api/orders/$id',
        data: payload,
      );

      if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
        final orderData = response.data['order'];
        if (orderData is Map<String, dynamic>) {
          return Order.fromJson(orderData);
        }
      }
      return null;
    } catch (e) {
      return null;
    }
  }
}
