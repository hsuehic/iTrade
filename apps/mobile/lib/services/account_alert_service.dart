import 'package:dio/dio.dart';

import 'api_client.dart';

/// Account profit alert rule (ROI % or absolute PnL over a UTC window).
class AccountAlertRule {
  final int id;
  final int? accountInfoId; // null => all accounts
  final String metric; // 'roi' | 'pnl'
  final String direction; // 'up' | 'down'
  final double threshold;
  final String window; // 'day' | 'month' | 'year'
  final bool enabled;
  final int? cooldownMin; // null => once per window

  const AccountAlertRule({
    required this.id,
    required this.accountInfoId,
    required this.metric,
    required this.direction,
    required this.threshold,
    required this.window,
    required this.enabled,
    this.cooldownMin,
  });

  factory AccountAlertRule.fromJson(Map<String, dynamic> json) {
    return AccountAlertRule(
      id: (json['id'] as num).toInt(),
      accountInfoId: (json['accountInfoId'] as num?)?.toInt(),
      metric: json['metric'] as String,
      direction: json['direction'] as String,
      threshold: (json['threshold'] as num).toDouble(),
      window: json['window'] as String? ?? 'month',
      enabled: json['enabled'] as bool? ?? true,
      cooldownMin: (json['cooldownMin'] as num?)?.toInt(),
    );
  }
}

/// CRUD for /api/account-alerts.
class AccountAlertService {
  AccountAlertService._internal();
  static final AccountAlertService instance = AccountAlertService._internal();

  final ApiClient _apiClient = ApiClient.instance;

  Future<List<AccountAlertRule>> list() async {
    final Response response = await _apiClient.getJson('/api/account-alerts');
    if (response.statusCode == 200 && response.data is Map<String, dynamic>) {
      final alerts = (response.data as Map<String, dynamic>)['alerts'] as List?;
      return (alerts ?? [])
          .map((e) => AccountAlertRule.fromJson(e as Map<String, dynamic>))
          .toList();
    }
    return [];
  }

  /// window defaults to 'month' (UTC) on the server when omitted.
  Future<bool> create({
    required String metric,
    required String direction,
    required double threshold,
    String window = 'month',
    int? accountInfoId,
    int? cooldownMin, // null => once per window
  }) async {
    final Response response = await _apiClient.postJson(
      '/api/account-alerts',
      data: {
        'metric': metric,
        'direction': direction,
        'threshold': threshold,
        'window': window,
        'accountInfoId': accountInfoId,
        'cooldownMin': cooldownMin,
      },
    );
    return response.statusCode == 201;
  }

  Future<bool> setEnabled(int id, bool enabled) async {
    final Response response = await _apiClient.patchJson(
      '/api/account-alerts/$id',
      data: {'enabled': enabled},
    );
    return response.statusCode == 200;
  }

  Future<bool> delete(int id) async {
    final Response response = await _apiClient.delete('/api/account-alerts/$id');
    return response.statusCode == 200;
  }
}
