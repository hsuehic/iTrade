// Regression test for the positions-list layout blow-up seen in production
// (2026-12 screenshot): a 20x BTC position rendered its market value one
// character per line because the unconstrained PnL column forced the middle
// Expanded column down to a single glyph of width.
//
// The fix rewrites _PositionItem as a multi-line layout. This test pins:
// 1. Every piece of info still renders for a long-symbol, long-price
//    position (BTC 20x with 5-digit prices).
// 2. No text overflows the row (RenderFlex overflow errors fail the test).
// 3. The tap callback still fires.

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_screenutil/flutter_screenutil.dart';

import 'package:ihsueh_itrade/models/portfolio.dart';
import 'package:ihsueh_itrade/widgets/portfolio/positions_list.dart';

Position _makePosition({
  required String symbol,
  required String side,
  required double leverage,
  required double quantity,
  required double avgPrice,
  required double markPrice,
  required double marketValue,
  double? liquidationPrice,
  bool canAdjustMargin = false,
  double unrealizedPnl = -25.27,
  double pnlPercentage = -0.06,
}) {
  return Position(
    id: 'p-$symbol',
    symbol: symbol,
    exchange: 'binance',
    side: side,
    quantity: quantity,
    avgPrice: avgPrice,
    markPrice: markPrice,
    unrealizedPnl: unrealizedPnl,
    leverage: leverage,
    marketValue: marketValue,
    pnlPercentage: pnlPercentage,
    liquidationPrice: liquidationPrice,
    canAdjustMargin: canAdjustMargin,
  );
}

Widget _wrap(Widget child) {
  return ScreenUtilInit(
    designSize: const Size(375, 10000),
    minTextAdapt: true,
    splitScreenMode: true,
    // NOTE: the builder's `child` param is null here (we don't pass one to
    // ScreenUtilInit) — reference the outer `child` captured by this closure.
    builder: (context, _) => MaterialApp(home: Scaffold(body: child)),
  );
}

/// Phone-class test surface so ScreenUtil scales like a real device
/// (default 800x600 surface makes every .w/.sp 2.13x and overflows rows
/// that are fine on real phones).
Future<void> _setPhoneSurface(WidgetTester tester) async {
  // 360x780 logical px like an iPhone 12/13/14-class device (dpr 3).
  tester.view.devicePixelRatio = 3.0;
  tester.view.physicalSize = const Size(1080, 2340);
  addTearDown(tester.view.reset);
}

void main() {
  testWidgets('renders 20x BTC position with long prices without overflow', (
    tester,
  ) async {
    await _setPhoneSurface(tester);
    final position = _makePosition(
      symbol: 'BTC/USDT:USDT',
      side: 'short',
      leverage: 20,
      quantity: 0.9,
      avgPrice: 42047.56,
      markPrice: 46719.51,
      marketValue: 42047.56,
      liquidationPrice: 48830.69,
      canAdjustMargin: true,
    );

    await tester.pumpWidget(_wrap(PositionsList(positions: [position])));
    await tester.pumpAndSettle();

    // All key data points are present.
    expect(find.text('BTCUSDT'), findsOneWidget);
    expect(find.text('SHORT'), findsOneWidget);
    expect(find.text('20x'), findsOneWidget);
    expect(find.text('Qty: 0.900000'), findsOneWidget);
    expect(find.text(r'$-25.27'), findsNWidgets(2)); // header badge + row PnL
    expect(find.text('-0.06%'), findsOneWidget);
    expect(find.text(r'$42047.56 → $46719.51'), findsOneWidget);
    expect(find.text(r'$48830.69'), findsOneWidget);

    // The layout bug made each text wrap mid-string (one char per line).
    // Flutter only wraps text when its render box is narrower than the
    // string, so assert the price range fits on a single line.
    final rangeText =
        tester.renderObject(find.text(r'$42047.56 → $46719.51').last)
            as RenderBox;
    // A one-line 10sp text is ~16px tall; the old stacked layout was 100px+.
    expect(rangeText.size.height, lessThan(24));
  });

  testWidgets('renders several positions incl. WLD long and ETH short', (
    tester,
  ) async {
    await _setPhoneSurface(tester);
    final positions = [
      _makePosition(
        symbol: 'WLD/USDC:USDC',
        side: 'long',
        leverage: 5,
        quantity: 72000,
        avgPrice: 0.25,
        markPrice: 0.24,
        marketValue: 17589.60,
        liquidationPrice: 0.20,
      ),
      _makePosition(
        symbol: 'ETH/USDT:USDT',
        side: 'short',
        leverage: 20,
        quantity: 12,
        avgPrice: 1550.46,
        markPrice: 1548.90,
        marketValue: 18586.82,
        liquidationPrice: 1623.88,
      ),
      _makePosition(
        symbol: 'ZAMA/USDT:USDT',
        side: 'long',
        leverage: 10,
        quantity: 260000,
        avgPrice: 0.03,
        markPrice: 0.03,
        marketValue: 8894.60,
        liquidationPrice: 0.03,
      ),
    ];

    await tester.pumpWidget(_wrap(PositionsList(positions: positions)));
    await tester.pumpAndSettle();

    expect(find.text('WLDUSDC'), findsOneWidget);
    expect(find.text('ETHUSDT'), findsOneWidget);
    expect(find.text('ZAMAUSDT'), findsOneWidget);
    expect(find.text('LONG'), findsNWidgets(2));
    expect(find.text('SHORT'), findsOneWidget);
    expect(find.text(r'$0.25 → $0.24'), findsOneWidget);
    expect(find.text(r'$1550.46 → $1548.90'), findsOneWidget);
    expect(find.text(r'$17589.60'), findsOneWidget);
    expect(find.text(r'$18586.82'), findsOneWidget);
    // All three must lay out without RenderFlex overflow exceptions.
  });

  testWidgets('tap callback fires and margin buttons invoke handler', (
    tester,
  ) async {
    await _setPhoneSurface(tester);
    Position? tapped;
    final List<(Position, bool)> marginCalls = [];

    final position = _makePosition(
      symbol: 'BTC/USDT:USDT',
      side: 'short',
      leverage: 20,
      quantity: 0.9,
      avgPrice: 42047.56,
      markPrice: 46719.51,
      marketValue: 42047.56,
      liquidationPrice: 48830.69,
      canAdjustMargin: true,
    );

    await tester.pumpWidget(
      _wrap(
        PositionsList(
          positions: [position],
          onPositionTap: (p) => tapped = p,
          onAdjustMargin: (p, isIncrease) => marginCalls.add((p, isIncrease)),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('BTCUSDT'));
    expect(tapped?.symbol, 'BTC/USDT:USDT');

    final increaseFinder = find.bySemanticsLabel('Increase margin for BTCUSDT');
    expect(increaseFinder, findsOneWidget);
    await tester.tap(increaseFinder);
    expect(marginCalls.length, 1);
    expect(marginCalls.last.$2, isTrue);

    final reduceFinder = find.bySemanticsLabel('Reduce margin for BTCUSDT');
    expect(reduceFinder, findsOneWidget);
    await tester.tap(reduceFinder);
    expect(marginCalls.length, 2);
    expect(marginCalls.last.$2, isFalse);
  });

  testWidgets('survives 320dp width, 1.3x text scale and a large PnL', (
    tester,
  ) async {
    // Review follow-up: the narrowest phone + accessibility text scale +
    // a long positive PnL string must not overflow Row 1 (PnL amount is
    // FittedBox-scaled, symbol/badges flex).
    await _setPhoneSurface(tester);
    tester.platformDispatcher.textScaleFactorTestValue = 1.3;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);

    final position = _makePosition(
      symbol: 'ZAMAUSDT', // long display symbol
      side: 'long',
      leverage: 20,
      quantity: 12345.67,
      avgPrice: 123456.78,
      markPrice: 123456.79,
      marketValue: 123456789.01,
      unrealizedPnl: 12345.67,
      pnlPercentage: 12.34,
      canAdjustMargin: true, // margin buttons must also survive 320dp/1.3x
    );

    await tester.pumpWidget(
      _wrap(
        SizedBox(
          width: 320,
          child: PositionsList(
            positions: [position],
            onAdjustMargin: (p, isIncrease) {},
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull); // no RenderFlex overflow
    expect(find.text('ZAMAUSDT'), findsOneWidget);
    expect(find.text(r'+$12345.67'), findsWidgets); // header + row
    // Margin buttons present and labeled (Wrap stacks them at this width).
    expect(
      find.bySemanticsLabel('Increase margin for ZAMAUSDT'),
      findsOneWidget,
    );
    expect(find.bySemanticsLabel('Reduce margin for ZAMAUSDT'), findsOneWidget);
  });
}
