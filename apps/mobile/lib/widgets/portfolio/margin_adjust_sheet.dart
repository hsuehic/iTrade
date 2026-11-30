import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_screenutil/flutter_screenutil.dart';
import '../../models/portfolio.dart';
import '../../services/copy_service.dart';
import '../../services/portfolio_service.dart';
import '../copy_text.dart';

/// Bottom sheet for adjusting (increase / reduce) a position's isolated
/// margin. Mirrors the web positions-table margin dialog:
/// loads limits (maxAdd / maxReduce / currentMargin), validates the amount,
/// submits, then reports back so the caller can refresh the positions list.
Future<void> showMarginAdjustSheet({
  required BuildContext context,
  required Position position,
  required bool isIncrease,
  required VoidCallback onSuccess,
}) {
  return showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    builder: (sheetContext) => Padding(
      padding:
          EdgeInsets.only(bottom: MediaQuery.of(sheetContext).viewInsets.bottom),
      child: _MarginAdjustSheet(
        position: position,
        isIncrease: isIncrease,
        onSuccess: onSuccess,
      ),
    ),
  );
}

class _MarginAdjustSheet extends StatefulWidget {
  final Position position;
  final bool isIncrease;
  final VoidCallback onSuccess;

  const _MarginAdjustSheet({
    required this.position,
    required this.isIncrease,
    required this.onSuccess,
  });

  @override
  State<_MarginAdjustSheet> createState() => _MarginAdjustSheetState();
}

class _MarginAdjustSheetState extends State<_MarginAdjustSheet> {
  final TextEditingController _amountController = TextEditingController();
  final _formKey = GlobalKey<FormState>();

  PositionMarginLimits? _limits;
  bool _isLoadingLimits = true;
  bool _isSubmitting = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _loadLimits();
  }

  @override
  void dispose() {
    _amountController.dispose();
    super.dispose();
  }

  Future<void> _loadLimits() async {
    try {
      final limits =
          await PortfolioService.instance.fetchPositionMarginLimits(
        widget.position.id,
      );
      if (!mounted) return;
      setState(() {
        _limits = limits;
        _isLoadingLimits = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _isLoadingLimits = false;
        // Keep the sheet usable without bounds — same as web, which still
        // lets the user submit with client-side-only validation.
      });
    }
  }

  Future<void> _submit() async {
    if (!_formKey.currentState!.validate()) return;

    setState(() {
      _isSubmitting = true;
      _error = null;
    });

    try {
      await PortfolioService.instance.adjustPositionMargin(
        positionId: widget.position.id,
        type: widget.isIncrease ? 'add' : 'reduce',
        amount: _amountController.text.trim(),
      );
      if (!mounted) return;
      Navigator.of(context).pop();
      widget.onSuccess();
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _isSubmitting = false;
        _error = _extractErrorMessage(e);
      });
    }
  }

  String _extractErrorMessage(Object e) {
    // The backend sends { error: '...' } in the response body (same contract
    // as web); pull the human-readable message out of a Dio error response.
    if (e is DioException) {
      final data = e.response?.data;
      if (data is Map<String, dynamic>) {
        final value = data['error'] ?? data['message'] ?? data['msg'];
        if (value is String && value.isNotEmpty) {
          return value;
        }
      } else if (data is String && data.isNotEmpty) {
        return data;
      }
      return 'Failed to adjust margin';
    }
    return e.toString();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final isIncrease = widget.isIncrease;

    return SafeArea(
      child: Padding(
        padding: EdgeInsets.all(16.w),
        child: Form(
          key: _formKey,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              // Title
              CopyText(
                isIncrease
                    ? 'screen.portfolio.margin.increase_title'
                    : 'screen.portfolio.margin.reduce_title',
                fallback:
                    isIncrease ? 'Increase Isolated Margin' : 'Reduce Isolated Margin',
                style: TextStyle(
                  fontSize: 18.sp,
                  fontWeight: FontWeight.w600,
                  color: isDark ? Colors.white : Colors.black87,
                ),
              ),
              SizedBox(height: 4),
              CopyText(
                'screen.portfolio.margin.description',
                params: {
                  'symbol': widget.position.symbol,
                  'exchange': widget.position.exchange,
                },
                fallback:
                    '${widget.position.symbol} on ${widget.position.exchange}',
                style: TextStyle(
                  fontSize: 12.sp,
                  color: isDark ? Colors.white54 : Colors.black54,
                ),
              ),
              SizedBox(height: 16),

              // Amount field
              CopyText(
                _limits != null
                    ? 'screen.portfolio.margin.amount_label_asset'
                    : 'screen.portfolio.margin.amount_label',
                params: {'asset': _limits?.marginAsset ?? ''},
                fallback: _limits != null
                    ? 'Amount (${_limits!.marginAsset})'
                    : 'Amount',
                style: TextStyle(
                  fontSize: 13.sp,
                  fontWeight: FontWeight.w500,
                  color: isDark ? Colors.white70 : Colors.black87,
                ),
              ),
              SizedBox(height: 8),
              TextFormField(
                controller: _amountController,
                enabled: !_isSubmitting,
                keyboardType:
                    const TextInputType.numberWithOptions(decimal: true),
                inputFormatters: [
                  FilteringTextInputFormatter.allow(
                    RegExp(r'^\d*\.?\d*$'),
                  ),
                ],
                decoration: InputDecoration(
                  hintText: '0.00',
                  errorText: _error,
                  suffixIcon: _limits != null
                      ? TextButton(
                          onPressed: _isSubmitting
                              ? null
                              : () {
                                  final max = isIncrease
                                      ? _limits!.maxAdd
                                      : _limits!.maxReduce;
                                  // Trim trailing zeros of the plain string.
                                  final maxStr = max
                                      .toStringAsFixed(
                                        8,
                                      )
                                      .replaceFirst(RegExp(r'0+$'), '')
                                      .replaceFirst(RegExp(r'\.$'), '');
                                  _amountController.text = max > 0 ? maxStr : '0';
                                },
                          child: CopyText(
                            'screen.portfolio.margin.max',
                            fallback: 'Max',
                            style: TextStyle(
                              fontSize: 12.sp,
                              color: theme.colorScheme.primary,
                            ),
                          ),
                        )
                      : null,
                ),
                validator: (value) {
                  final amount = double.tryParse(value?.trim() ?? '');
                  final copy = CopyService.instance;
                  if (value == null ||
                      value.trim().isEmpty ||
                      amount == null ||
                      amount <= 0) {
                    return copy.t(
                      'screen.portfolio.margin.invalid_amount',
                      fallback: 'Amount must be a positive number',
                    );
                  }
                  if (_limits != null) {
                    final max =
                        isIncrease ? _limits!.maxAdd : _limits!.maxReduce;
                    if (amount > max) {
                      final maxStr = _trimZeros(max.toStringAsFixed(8));
                      return copy.t(
                        isIncrease
                            ? 'screen.portfolio.margin.exceeds_max_add'
                            : 'screen.portfolio.margin.exceeds_max_reduce',
                        params: {'amount': maxStr, 'asset': _limits!.marginAsset},
                        fallback: isIncrease
                            ? 'Amount exceeds the maximum addable margin ($maxStr ${_limits!.marginAsset})'
                            : 'Amount exceeds the maximum reducible margin ($maxStr ${_limits!.marginAsset})',
                      );
                    }
                  }
                  return null;
                },
              ),
              SizedBox(height: 12),

              // Limits info
              if (_isLoadingLimits)
                CopyText(
                  'screen.portfolio.margin.loading_limits',
                  fallback: 'Loading margin limits...',
                  style: TextStyle(
                    fontSize: 12.sp,
                    color: isDark ? Colors.white54 : Colors.black54,
                  ),
                )
              else if (_limits != null) ...[
                if (_limits!.currentMargin != null)
                  CopyText(
                    'screen.portfolio.margin.current_margin',
                    params: {
                      'amount': _trimZeros(_limits!.currentMargin.toString()),
                      'asset': _limits!.marginAsset,
                    },
                    fallback:
                        'Current margin: ${_trimZeros(_limits!.currentMargin.toString())} ${_limits!.marginAsset}',
                    style: TextStyle(
                      fontSize: 12.sp,
                      color: isDark ? Colors.white54 : Colors.black54,
                    ),
                  ),
                CopyText(
                  isIncrease
                      ? 'screen.portfolio.margin.max_add'
                      : 'screen.portfolio.margin.max_reduce',
                  params: {
                    'amount': _trimZeros((isIncrease
                            ? _limits!.maxAdd
                            : _limits!.maxReduce)
                        .toStringAsFixed(8)),
                    'asset': _limits!.marginAsset,
                  },
                  fallback:
                      '${isIncrease ? 'Maximum addable' : 'Maximum reducible'}: ${_trimZeros((isIncrease ? _limits!.maxAdd : _limits!.maxReduce).toStringAsFixed(8))} ${_limits!.marginAsset}',
                  style: TextStyle(
                    fontSize: 12.sp,
                    color: isDark ? Colors.white54 : Colors.black54,
                  ),
                ),
              ] else
                CopyText(
                  'screen.portfolio.margin.bounds_not_available',
                  fallback:
                      'Unable to load margin limits for this position.',
                  style: TextStyle(
                    fontSize: 12.sp,
                    color: isDark ? Colors.white54 : Colors.black54,
                  ),
                ),
              SizedBox(height: 20),

              // Buttons
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton(
                      onPressed: _isSubmitting
                          ? null
                          : () => Navigator.of(context).pop(),
                      child: CopyText(
                        'screen.portfolio.margin.cancel',
                        fallback: 'Cancel',
                        style: TextStyle(fontSize: 14.sp),
                      ),
                    ),
                  ),
                  SizedBox(width: 12),
                  Expanded(
                    child: FilledButton(
                      onPressed: _isSubmitting ? null : _submit,
                      child: _isSubmitting
                          ? SizedBox(
                              width: 18.w,
                              height: 18.w,
                              child: const CircularProgressIndicator(
                                strokeWidth: 2,
                              ),
                            )
                          : CopyText(
                              'screen.portfolio.margin.confirm',
                              fallback: 'Confirm',
                              style: TextStyle(fontSize: 14.sp),
                            ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  String _trimZeros(String s) {
    return s.replaceFirst(RegExp(r'0+$'), '').replaceFirst(RegExp(r'\.$'), '');
  }
}
